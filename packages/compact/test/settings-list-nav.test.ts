import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type ExtensionCommandContext, initTheme } from "@earendil-works/pi-coding-agent";
import { getKeybindings, type SettingsList, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { MODE_POLICIES } from "../src/app/mode-policy.ts";
import type { DesiredSmartCompactPolicy, SmartCompactPolicy } from "../src/app/smart-compact-policy.ts";
import { createHomeList, type HomeOptions } from "../src/ui/home-overlay.ts";
import {
  createSettingsController,
  createSettingsList,
  GlobalSettingsCoordinator,
  showSmartCompactSettings,
} from "../src/ui/settings-overlay.ts";
import { loadConfig, readGlobalConfigValue, resetConfigCache, writeGlobalConfigValue } from "../../shared/src/utils/config.ts";
import { resetIssuesForTests } from "../../shared/src/utils/issues.ts";

const DOWN = "\x1b[B";
const ENTER = "\r";
const ESC = "\x1b";
const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

beforeAll(() => initTheme("dark", false));

const originalHome = process.env.HOME;
let home = "";
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "settings-list-nav-"));
  process.env.HOME = home;
  fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
  resetConfigCache();
  resetIssuesForTests();
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  resetConfigCache();
  resetIssuesForTests();
});

function policyHarness() {
  let overrides: Partial<DesiredSmartCompactPolicy> = {};
  const updates: unknown[] = [];
  const policy = {
    snapshot: () => ({
      agentToolAccess: overrides.agentToolAccess ?? "inherit",
      agentToolEnabled: true,
      autoTrigger: overrides.autoTrigger ?? true,
      showStatus: overrides.showStatus ?? true,
    }),
    branchOverrides: () => ({ ...overrides }),
    update: (patch: Partial<DesiredSmartCompactPolicy>) => {
      updates.push(patch);
      overrides = { ...overrides, ...patch };
      return { ok: true, policy: policy.snapshot() };
    },
    reset: (field: keyof DesiredSmartCompactPolicy) => {
      delete overrides[field];
      return { ok: true, policy: policy.snapshot() };
    },
  } as unknown as SmartCompactPolicy;
  return { policy, updates };
}

const ctx = { ui: { notify: () => { } }, modelRegistry: { getAvailable: () => [] } } as unknown as ExtensionCommandContext;

function open(coordinator = new GlobalSettingsCoordinator(), onClose = () => { }) {
  const harness = policyHarness();
  const list = createSettingsList({ policy: harness.policy, ctx, coordinator }, onClose, { maxVisible: 100 });
  return { list, coordinator, ...harness };
}

const leaf = (list: unknown) => {
  let active = list as { submenuComponent?: unknown };
  while (active.submenuComponent) active = active.submenuComponent as typeof active;
  return active as unknown as SettingsList;
};

describe("scope", () => {
  it("writes a global row to settings.json and never to the branch policy", async () => {
    const { list, coordinator, updates } = open();
    list.selectItem("autoTrigger");
    list.handleInput(ENTER);
    await coordinator.settled();
    expect(readGlobalConfigValue("autoTrigger")).not.toBeUndefined();
    expect(updates).toEqual([]);
  });

  it("writes a This session row to the policy and never to settings.json", async () => {
    const { list, coordinator, updates } = open();
    list.selectItem("session:autoTrigger");
    list.handleInput(ENTER);
    await coordinator.settled();
    expect(updates).toHaveLength(1);
    expect(readGlobalConfigValue("autoTrigger")).toBeUndefined();
    expect(stripTerminalSequences(list.render(100).join("\n"))).toMatch(/→ Automatic compaction\s+enabled/);
  });

  it("r returns a This session row to inherits without touching settings.json", async () => {
    const { list, coordinator } = open();
    list.selectItem("session:autoTrigger");
    list.handleInput(ENTER);
    list.handleInput("r");
    await coordinator.settled();
    expect(stripTerminalSequences(list.render(100).join("\n"))).toMatch(/→ Automatic compaction\s+inherits/);
    expect(readGlobalConfigValue("autoTrigger")).toBeUndefined();
  });
});

describe("changed mark", () => {
  it("marks a row holding a stored value and clears it on reset", async () => {
    await writeGlobalConfigValue("mode", "fast");
    const { list, coordinator } = open();
    const shown = () => stripTerminalSequences(list.render(100).join("\n"));
    expect(shown()).toMatch(/Mode •/);
    list.selectItem("mode");
    list.handleInput("r");
    await coordinator.settled();
    expect(shown()).not.toMatch(/Mode •/);
  });
});

describe("width", () => {
  it("never renders a line wider than the terminal, on every row", () => {
    for (const width of [20, 40, 60, 80, 120]) {
      const { list } = open();
      const rows = (list as unknown as { items: unknown[] }).items.length;
      for (let index = 0; index < rows; index++) {
        for (const line of list.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        list.handleInput(DOWN);
      }
    }
  });
});

describe("ignored-settings warning", () => {
  it("wraps at 80 columns so every key stays visible", () => {
    fs.writeFileSync(
      path.join(home, ".pi", "agent", "settings.json"),
      JSON.stringify({ smartCompact: { minContextPercent: -5, scrubPii: "yes", backupEnabled: "no" } }),
    );
    resetConfigCache();
    loadConfig();
    let component: { render(width: number): string[] } | undefined;
    void showSmartCompactSettings({
      ...ctx,
      ui: {
        notify: () => { },
        custom: (factory: (...args: unknown[]) => typeof component) => new Promise<void>((resolve) => {
          component = factory({ requestRender: () => { }, terminal: { rows: 24, columns: 80 } }, theme, getKeybindings(), resolve);
        }),
      },
    } as unknown as ExtensionCommandContext, policyHarness().policy);
    const lines = component!.render(80).map((line) => stripTerminalSequences(line));
    const shown = lines.join("|");
    for (const key of ["minContextPercent", "scrubPii", "backupEnabled"]) expect(shown).toContain(key);
    for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(80);
  });
});

describe("focus", () => {
  it("lets the host reach the editor inside the list", () => {
    const { list } = open();
    const controller = createSettingsController(list, list, () => { });
    controller.focused = true;
    list.selectItem("minContextPercent");
    controller.handleInput?.(ENTER);
    expect(controller.render(80).join("\n")).toContain("Enter save");
  });
});

describe("Home", () => {
  const options = (): HomeOptions => ({
    ctx,
    policy: policyHarness().policy,
    coordinator: new GlobalSettingsCoordinator(),
    onApplied: () => { },
    applyPatch: async () => { throw new Error("unused"); },
    compactNow: () => ({ value: "ok" }),
    readiness: () => Promise.withResolvers<never>().promise,
    effectiveState: async () => "",
  });
  const text = (list: { render(width: number): readonly string[] }) => stripTerminalSequences(list.render(100).join("\n"));

  it("opens the full list from Settings > Advanced and one Esc returns to Settings", () => {
    const home = createHomeList(options(), () => { }, () => { });
    home.selectItem("settings");
    home.handleInput(ENTER);
    leaf(home).selectItem("advanced");
    home.handleInput(ENTER);
    expect(text(home)).toContain("This session · Agent can compact");
    home.handleInput(ESC);
    expect(text(home)).not.toContain("This session");
    expect(text(home)).toContain("How it runs");
    home.handleInput(ESC);
    expect(text(home)).toContain("Compact now");
  });

  it("keeps editors in the list working under Home", async () => {
    const home = createHomeList(options(), () => { }, () => { });
    home.selectItem("settings");
    home.handleInput(ENTER);
    leaf(home).selectItem("advanced");
    home.handleInput(ENTER);
    leaf(home).selectItem("minContextPercent");
    home.handleInput(ENTER);
    home.handleInput("7");
    home.handleInput("5");
    home.handleInput(ENTER);
    await (leaf(home) as unknown as { settled?: () => Promise<void> }).settled?.();
    expect(readGlobalConfigValue("minContextPercent")).toBe(75);
  });
});

describe("Esc hints state what Esc does", () => {
  const hint = (component: { render(width: number): readonly string[] }) =>
    stripTerminalSequences(component.render(100).join("\n")).match(/(?:choose · Enter select · |Enter change\/open · r reset · )Esc (\w+)/)?.[1];
  const options = (): HomeOptions => ({
    ctx,
    policy: policyHarness().policy,
    coordinator: new GlobalSettingsCoordinator(),
    onApplied: () => { },
    applyPatch: async () => { throw new Error("unused"); },
    compactNow: () => ({ value: "ok" }),
    readiness: () => Promise.withResolvers<never>().promise,
    effectiveState: async () => "",
  });

  it("the settings screen closes on Esc", () => {
    let closed = 0;
    let component: { render(width: number): string[]; handleInput?(data: string): void } | undefined;
    void showSmartCompactSettings({
      ...ctx,
      ui: {
        notify: () => { },
        custom: (factory: (...args: unknown[]) => typeof component) => new Promise<void>((resolve) => {
          component = factory({ requestRender: () => { }, terminal: { rows: 24, columns: 80 } }, theme, getKeybindings(), () => { closed++; resolve(); });
        }),
      },
    } as unknown as ExtensionCommandContext, policyHarness().policy);
    expect(hint(component!)).toBe("close");
    component!.handleInput?.(ESC);
    expect(closed).toBe(1);
  });

  it("Home: Esc closes the home list, goes back from sub-lists and from the full list", () => {
    let finished = 0;
    const home = createHomeList(options(), () => { finished++; }, () => { });
    expect(hint(home)).toBe("close");
    home.selectItem("settings");
    home.handleInput(ENTER);
    expect(hint(home)).toBe("back");
    leaf(home).selectItem("advanced");
    home.handleInput(ENTER);
    expect(hint(home)).toBe("back");
    home.handleInput(ESC);
    expect(hint(home)).toBe("back");
    expect(stripTerminalSequences(home.render(100).join("\n"))).toContain("How it runs");
    home.handleInput(ESC);
    expect(hint(home)).toBe("close");
    home.selectItem("history");
    home.handleInput(ENTER);
    expect(hint(home)).toBe("back");
    home.handleInput(ESC);
    expect(finished).toBe(0);
    home.handleInput(ESC);
    expect(finished).toBe(1);
  });

  it("a list opened from the settings list goes back", () => {
    const { list } = open();
    list.selectItem("thorough");
    list.handleInput(ENTER);
    expect(hint(list)).toBe("back");
    leaf(list).selectItem("summaryBudgetTokens");
    list.handleInput(ENTER);
    // an open editor owns the keys: r and arrows never reach the outer list
    for (const key of ["r", DOWN]) {
      list.handleInput(key);
      expect(stripTerminalSequences(list.render(100).join("\n"))).toContain("Enter save");
    }
    list.handleInput(ESC);
    list.handleInput(ESC);
    expect(stripTerminalSequences(list.render(100).join("\n"))).toContain("This session · Agent can compact");
  });

  // r must reach the nested list: the stored value is cleared, its sibling stays
  // The reset write is fire-and-forget (no settled hook), so poll with a bound instead of a fixed sleep.
  const resetDone = async (key: Parameters<typeof readGlobalConfigValue>[0]) => {
    for (let tries = 0; tries < 100 && readGlobalConfigValue(key) !== undefined; tries++) await Bun.sleep(5);
  };

  it("r resets the selected row", async () => {
    const { list } = open();
    await writeGlobalConfigValue("maxLlmCalls", 7);
    await writeGlobalConfigValue("maxLatencyMs", 90000);
    list.selectItem("maxLlmCalls");
    list.handleInput("r");
    await resetDone("maxLlmCalls");
    expect(readGlobalConfigValue("maxLlmCalls")).toBeUndefined();
    expect(readGlobalConfigValue("maxLatencyMs")).toBe(90000);
  });

  it("r resets the selected budget row two lists deep", async () => {
    const { list } = open();
    const profile = MODE_POLICIES.thorough.profile;
    const budget = `profiles.${profile}.summaryBudgetTokens` as "profiles.light.summaryBudgetTokens";
    const sibling = `profiles.${profile}.keepRecentTokens` as "profiles.light.keepRecentTokens";
    await writeGlobalConfigValue(budget, 20000);
    await writeGlobalConfigValue(sibling, 8000);
    list.selectItem("thorough");
    list.handleInput(ENTER);
    leaf(list).selectItem("summaryBudgetTokens");
    list.handleInput("r");
    await resetDone(budget);
    expect(readGlobalConfigValue(budget)).toBeUndefined();
    expect(readGlobalConfigValue(sibling)).toBe(8000);
    expect(stripTerminalSequences(list.render(100).join("\n"))).toContain("Summary size");
  });
});
