import { fakeCustom, useTempHome } from "./fixtures.ts";
import { beforeAll, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { type ExtensionCommandContext, initTheme } from "@earendil-works/pi-coding-agent";
import { type SettingItem, stripTerminalSequences } from "@earendil-works/pi-tui";
import { BACKUP_MAX_AGE_MS, BACKUP_MAX_FILES, SEVEN_DAYS_MS } from "../../shared/src/constants.ts";
import { readGlobalConfigValue, writeGlobalConfigValue } from "../../shared/src/utils/config.ts";
import { INACTIVE_PREFIX } from "../../shared/src/ui/settings-list.ts";
import type { SmartSettingsList } from "../../shared/src/ui/settings-list.ts";
import type { SmartCompactPolicy } from "../src/app/smart-compact-policy.ts";
import { BEHAVIOR_PROFILES, type ConfigPatch } from "../src/ui/profiles.ts";
import { complexConfigPaths } from "../src/ui/settings-complex.ts";
import * as overlay from "../src/ui/settings-overlay.ts";

const ENTER = "\r";
const ESC = "\x1b";

const TOP_LEVEL_KEYS = [
  "autoTrigger", "autoTriggerStrategy", "minContextPercent", "maxContextTokens", "prepareContextPercent", "mode",
  "requireApproval", "agentToolAccess", "summaryModel", "segmentationModel",
  "summaryThinkingLevel", "segmentationThinkingLevel", "memoryBackend", "hindsightBaseUrl", "hindsightBankId",
  "hindsightApiKeyEnv", "hindsightTimeoutMs", "mnemopiDataDir", "toolLoading", "contextNavigationEnabled",
  "contextRecallEnabled", "contextPivotEnabled", "contextCacheRetention", "contextHygieneEnabled", "artifactOffloadEnabled", "pinPaths",
  "scrubSecrets", "scrubPii", "backupEnabled", "backupDir", "showStatus", "maxLlmCalls",
  "maxLlmInputTokens", "maxLatencyMs", "autoTriggerTimeoutMs", "pendingTtlMs",
];

beforeAll(() => initTheme("dark", false));

const home = useTempHome("settings-list-");

const policy = {
  snapshot: () => ({ agentToolAccess: "inherit", agentToolEnabled: true, autoTrigger: true, showStatus: true }),
  branchOverrides: () => ({}),
} as unknown as SmartCompactPolicy;
const ctx = { ui: { notify: () => { } }, modelRegistry: { getAvailable: () => [] } } as unknown as ExtensionCommandContext;

const itemsOf = (list: SmartSettingsList) => (list as unknown as { items: SettingItem[] }).items;

describe("settings screen", () => {
  function open(rows = 24) {
    const fake = fakeCustom(rows);
    const screen = {
      ui: { notify: () => { }, custom: fake.custom },
      modelRegistry: { getAvailable: () => [] },
    } as unknown as ExtensionCommandContext;
    void overlay.showSmartCompactSettings(screen, policy);
    expect(fake.component).toBeDefined();
    return fake.component!;
  }

  it("is one list of groups: no tab header, This session first, the footer hint says close", () => {
    const shown = stripTerminalSequences(open().render(100).join("\n"));
    expect(shown).not.toContain("[Compaction]");
    expect(shown).not.toContain("Tab tab");
    expect(shown).toMatch(/→ This session\s+inherits/);
    expect(shown.indexOf("This session")).toBeLessThan(shown.indexOf("Compaction"));
    expect(shown).toContain("Esc close");
  });

  it("keeps the page keys on the list", () => {
    expect(open().capturesViewportInput).toBe(true);
  });

  it("fits a 24-row terminal with a description shown", () => {
    const lines = open(24).render(100);
    expect(lines.length).toBeLessThanOrEqual(24 - 3);
  });
});

describe("settings rows", () => {
  const env = (extra: Partial<Parameters<typeof overlay.createSettingsList>[0]> = {}) => ({ policy, ctx, ...extra });

  it("lists every top-level key once, the groups in order, and the budgets behind three rows", () => {
    const items = itemsOf(overlay.createSettingsList(env(), () => { }));
    const ids = items.map((item) => item.id);
    expect(ids.filter((id) => TOP_LEVEL_KEYS.includes(id)).sort()).toEqual([...TOP_LEVEL_KEYS].sort());
    expect(new Set(ids).size).toBe(ids.length);
    const labels = items.map((item) => item.label.replace(/ •$/, ""));
    const groups = labels.flatMap((label) => (label.includes(" · ") ? [label.split(" · ")[0]!] : []));
    expect(groups).toEqual(["This session", "Presets", "Models", "Compaction", "Agent", "Session", "Cleanup", "Output", "Memory", "Privacy", "Backups", "Thinking", "Mode budgets"]);
    expect(labels.slice(-3)).toEqual(["Thorough budgets", "Balanced budgets", "Fast budgets"].map((label, index) => index ? label : "Mode budgets · " + label));
  });

  it("hides Memory and only the Session rows of Context when those packages are absent, keeping cleanup", () => {
    const ids = (extensions: object) => itemsOf(overlay.createSettingsList(env({ extensions } as never), () => { })).map((item) => item.id);
    const none = ids({});
    for (const id of ["memoryBackend", "hindsightBaseUrl", "mnemopiDataDir", "contextNavigationEnabled", "contextRecallEnabled", "contextPivotEnabled", "contextCacheRetention"]) expect(none).not.toContain(id);
    for (const id of ["contextHygieneEnabled", "artifactOffloadEnabled", "pinPaths", "autoTrigger"]) expect(none).toContain(id);
    const sessionOnly = ids({ session: {} });
    expect(sessionOnly).toContain("contextNavigationEnabled");
    expect(sessionOnly).not.toContain("memoryBackend");
    const memoryOnly = ids({ memory: {} });
    expect(memoryOnly).toContain("memoryBackend");
    expect(memoryOnly).not.toContain("contextPivotEnabled");
    expect(ids({ session: {}, memory: {} })).toEqual(itemsOf(overlay.createSettingsList(env(), () => { })).map((item) => item.id));
  });

  it("reaches every profile path through the three budget rows", () => {
    const list = overlay.createSettingsList(env(), () => { });
    const reached: string[] = [];
    for (const mode of ["thorough", "balanced", "fast"]) {
      list.selectItem(mode);
      list.handleInput(ENTER);
      const sub = (list as unknown as { submenuComponent: SmartSettingsList }).submenuComponent;
      reached.push(...itemsOf(sub).map((item) => item.id));
      list.handleInput(ESC);
    }
    expect(reached.sort()).toEqual(complexConfigPaths().filter((id) => id.startsWith("profiles.")).sort());
  });

  it("shows the retention numbers from the code and cannot edit them", () => {
    const list = overlay.createSettingsList(env(), () => { });
    const row = (id: string) => itemsOf(list).find((item) => item.id === id)!;
    expect(row("retention:backup").currentValue).toBe("up to " + BACKUP_MAX_FILES + " files, " + BACKUP_MAX_AGE_MS / 86_400_000 + " days");
    expect(row("retention:cache").currentValue).toBe("pruned after " + SEVEN_DAYS_MS / 86_400_000 + " days");
    for (const id of ["retention:backup", "retention:cache"]) {
      expect(row(id).description).toContain("cannot be changed");
      expect(row(id).submenu).toBeUndefined();
      expect(row(id).values).toBeUndefined();
      const before = row(id).currentValue;
      list.selectItem(id);
      list.handleInput(ENTER);
      list.handleInput("r");
      expect(row(id).currentValue).toBe(before);
    }
    expect(fs.existsSync(path.join(home(), ".pi", "agent", "settings.json"))).toBe(false);
  });

  it("writes every key of a mode preset in one call", async () => {
    const patches: ConfigPatch[] = [];
    const list = overlay.createSettingsList(env({
      writePatch: async (patch) => {
        patches.push(patch);
        const { writeGlobalConfigValues } = await import("../../shared/src/utils/config.ts");
        return writeGlobalConfigValues(patch);
      },
    }), () => { });
    list.selectItem("preset");
    list.handleInput(ENTER);
    const sub = (list as unknown as { submenuComponent: SmartSettingsList }).submenuComponent;
    sub.selectItem("automatic");
    sub.handleInput(ENTER);
    await Bun.sleep(20);
    const automatic = BEHAVIOR_PROFILES.find((profile) => profile.id === "automatic")!.patch;
    expect(patches).toEqual([automatic]);
    expect(Object.keys(automatic).length).toBeGreaterThan(1);
    for (const [key, value] of Object.entries(automatic)) {
      expect(readGlobalConfigValue(key as never)).toBe(value as never);
    }
    expect(itemsOf(list).find((item) => item.id === "preset")!.currentValue).toContain("Fully automatic");
  });
});

describe("navigation settings", () => {
  const ctx = { ui: { notify: () => { } } } as unknown as ExtensionCommandContext;
  const policy = {
    snapshot: () => ({ agentToolAccess: "inherit", agentToolEnabled: true, autoTrigger: true, showStatus: true }),
    branchOverrides: () => ({}),
  } as unknown as SmartCompactPolicy;

  it("keeps explicit sub-feature values while the master switch makes them inactive", async () => {
    await writeGlobalConfigValue("contextPivotEnabled", false);
    const coordinator = new overlay.GlobalSettingsCoordinator();
    const list = overlay.createSettingsList({ policy, ctx, coordinator }, () => { }, { maxVisible: 100 });
    const pivotRow = () => list.render(120).find((line) => line.includes("Return to an anchor"))!;
    expect(pivotRow()).not.toContain(INACTIVE_PREFIX);

    list.selectItem("contextNavigationEnabled");
    list.handleInput(ENTER); // default → enabled
    list.handleInput(ENTER); // enabled → disabled
    await coordinator.settled();
    expect(readGlobalConfigValue("contextNavigationEnabled")).toBe(false);
    expect(pivotRow()).toContain(INACTIVE_PREFIX);
    expect(readGlobalConfigValue("contextPivotEnabled")).toBe(false);

    list.handleInput(ENTER); // disabled → default (on)
    await coordinator.settled();
    expect(pivotRow()).not.toContain(INACTIVE_PREFIX);
    expect(readGlobalConfigValue("contextPivotEnabled")).toBe(false);
  });

  it("stores tool loading as its config value", async () => {
    const coordinator = new overlay.GlobalSettingsCoordinator();
    const applied: string[] = [];
    const list = overlay.createSettingsList({ policy, ctx, coordinator, onApplied: (id) => { applied.push(id); } }, () => { });
    list.selectItem("toolLoading");
    list.handleInput(ENTER);
    list.handleInput(ENTER);
    await coordinator.settled();
    expect(readGlobalConfigValue("toolLoading")).toBe("eager");
    expect(applied).toEqual(["toolLoading", "toolLoading"]);
  });
});
