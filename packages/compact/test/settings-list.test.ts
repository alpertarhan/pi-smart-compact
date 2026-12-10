import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type ExtensionCommandContext, initTheme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, type SettingItem, stripTerminalSequences } from "@earendil-works/pi-tui";
import { BACKUP_MAX_AGE_MS, BACKUP_MAX_FILES, SEVEN_DAYS_MS } from "../../shared/src/constants.ts";
import { readGlobalConfigValue, resetConfigCache } from "../../shared/src/utils/config.ts";
import type { SmartSettingsList } from "../../shared/src/ui/settings-list.ts";
import type { SmartCompactPolicy } from "../src/app/smart-compact-policy.ts";
import { BEHAVIOR_PROFILES, type ConfigPatch } from "../src/ui/profiles.ts";
import { complexConfigPaths } from "../src/ui/settings-complex.ts";
import * as overlay from "../src/ui/settings-overlay.ts";

const ENTER = "\r";
const ESC = "\x1b";
const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

const TOP_LEVEL_KEYS = [
  "autoTrigger", "autoTriggerStrategy", "minContextPercent", "maxContextTokens", "prepareContextPercent", "mode",
  "requireApproval", "agentToolAccess", "summaryModel", "segmentationModel", "verificationModel",
  "summaryThinkingLevel", "segmentationThinkingLevel", "memoryBackend", "hindsightBaseUrl", "hindsightBankId",
  "hindsightApiKeyEnv", "hindsightTimeoutMs", "mnemopiDataDir", "toolLoading", "contextNavigationEnabled",
  "contextRecallEnabled", "contextPivotEnabled", "contextHygieneEnabled", "artifactOffloadEnabled", "pinPaths",
  "scrubSecrets", "scrubPii", "backupEnabled", "backupDir", "showStatus", "zeroCallEnabled", "maxLlmCalls",
  "maxLlmInputTokens", "maxLatencyMs", "autoTriggerTimeoutMs", "pendingTtlMs",
];

beforeAll(() => initTheme("dark", false));

const originalHome = process.env.HOME;
let home = "";
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "settings-list-"));
  process.env.HOME = home;
  fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
  resetConfigCache();
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  resetConfigCache();
});

const policy = {
  snapshot: () => ({ agentToolAccess: "inherit", agentToolEnabled: true, autoTrigger: true, showStatus: true }),
  branchOverrides: () => ({}),
} as unknown as SmartCompactPolicy;
const ctx = { ui: { notify: () => { } }, modelRegistry: { getAvailable: () => [] } } as unknown as ExtensionCommandContext;

const itemsOf = (list: SmartSettingsList) => (list as unknown as { items: SettingItem[] }).items;

describe("settings screen", () => {
  function open(rows = 24) {
    let component: { render(width: number): string[]; handleInput?(data: string): void; capturesViewportInput?: boolean } | undefined;
    const screen = {
      ui: {
        notify: () => { },
        custom: (factory: (...args: unknown[]) => typeof component) => new Promise<void>((resolve) => {
          component = factory({ requestRender: () => { }, terminal: { rows, columns: 80 } }, theme, getKeybindings(), resolve);
        }),
      },
      modelRegistry: { getAvailable: () => [] },
    } as unknown as ExtensionCommandContext;
    void overlay.showSmartCompactSettings(screen, policy);
    expect(component).toBeDefined();
    return component!;
  }

  it("is one list: no tab header, the session rows first, the footer hint says close", () => {
    const shown = stripTerminalSequences(open().render(100).join("\n"));
    expect(shown).not.toContain("[Compaction]");
    expect(shown).not.toContain("Tab tab");
    expect(shown).toContain("This session · Agent can compact");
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
    expect(groups).toEqual(["This session", "Presets", "Models", "Compaction", "Agent", "Session", "Output", "Memory", "Privacy", "Backups", "Thinking", "Mode budgets"]);
    expect(labels.slice(-3)).toEqual(["Thorough budgets", "Balanced budgets", "Fast budgets"].map((label, index) => index ? label : "Mode budgets · " + label));
  });

  it("reaches all 18 profile paths through the three budget rows", () => {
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
    expect(fs.existsSync(path.join(home, ".pi", "agent", "settings.json"))).toBe(false);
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
