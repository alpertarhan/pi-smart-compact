import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type ExtensionCommandContext, initTheme } from "@earendil-works/pi-coding-agent";
import { type SettingsList, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { MODE_POLICIES } from "../src/app/mode-policy.ts";
import type { DesiredSmartCompactPolicy, SmartCompactPolicy } from "../src/app/smart-compact-policy.ts";
import { createHomeList, type HomeOptions } from "../src/ui/home-overlay.ts";
import { createSettingsController, createSettingsTabs, GlobalSettingsCoordinator } from "../src/ui/settings-overlay.ts";
import type { SettingsTabs } from "../src/ui/settings-tabs.ts";
import { readGlobalConfigValue, resetConfigCache, writeGlobalConfigValue } from "../packages/shared/src/utils/config.ts";

const RIGHT = "\x1b[C";
const LEFT = "\x1b[D";
const TAB = "\t";
const SHIFT_TAB = "\x1b[Z";
const ENTER = "\r";
const ESC = "\x1b";
const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

beforeAll(() => initTheme("dark", false));

const originalHome = process.env.HOME;
let home = "";
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "settings-tabs-"));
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

function open(coordinator = new GlobalSettingsCoordinator(), onCancel = () => { }) {
  const harness = policyHarness();
  const tabs = createSettingsTabs(harness.policy, ctx, plainTheme, onCancel, () => { }, coordinator);
  return { tabs, coordinator, ...harness };
}

const header = (tabs: SettingsTabs, width = 100) => stripTerminalSequences(tabs.render(width)[0]!);
const activeList = (tabs: SettingsTabs) => tabs.submenuComponent as SettingsList;

describe("tab navigation", () => {
  it("moves with arrows and Tab, wrapping at both ends", () => {
    const { tabs } = open();
    expect(header(tabs)).toContain("[Compaction]");
    tabs.handleInput(RIGHT);
    expect(header(tabs)).toContain("[Models]");
    tabs.handleInput(TAB);
    expect(header(tabs)).toContain("[Memory]");
    tabs.handleInput(LEFT);
    tabs.handleInput(SHIFT_TAB);
    expect(header(tabs)).toContain("[Compaction]");
    tabs.handleInput(LEFT);
    expect(header(tabs)).toContain("[Branch]");
    tabs.handleInput(RIGHT);
    expect(header(tabs)).toContain("[Compaction]");
  });

  it("labels the tabs and shows the category description as subtitle", () => {
    const { tabs } = open();
    expect(header(tabs)).toBe("[Compaction]  Models  Memory  Tools  Cleanup  Privacy  Advanced  Branch");
    expect(tabs.render(100).map(stripTerminalSequences)).toContain(
      "When it starts, which engine, how much detail, and approval",
    );
  });

  it("passes arrow keys to an open editor instead of switching tab", () => {
    const { tabs } = open();
    activeList(tabs).selectItem("minContextPercent");
    tabs.handleInput(ENTER);
    tabs.handleInput(LEFT);
    tabs.handleInput(RIGHT);
    tabs.handleInput(TAB);
    expect(header(tabs)).toContain("[Compaction]");
    expect(tabs.render(100).join("\n")).not.toContain("Tab tab");
    tabs.handleInput(ESC);
    expect(tabs.render(100).join("\n")).toContain("Tab tab");
    tabs.handleInput(RIGHT);
    expect(header(tabs)).toContain("[Models]");
  });

  it("collapses the header when the tabs do not fit", () => {
    const { tabs } = open();
    tabs.handleInput(RIGHT);
    expect(header(tabs, 40)).toBe("‹ [Models] ›  2/8");
  });
});

describe("scope", () => {
  it("writes global tabs to settings.json and never to the branch policy", async () => {
    const { tabs, coordinator, updates } = open();
    activeList(tabs).selectItem("autoTrigger");
    tabs.handleInput(ENTER);
    await coordinator.settled();
    expect(readGlobalConfigValue("autoTrigger")).not.toBeUndefined();
    expect(updates).toEqual([]);
  });

  it("writes the Branch tab to the policy and never to settings.json", async () => {
    const { tabs, coordinator, updates } = open();
    tabs.handleInput(LEFT);
    activeList(tabs).selectItem("autoTrigger");
    tabs.handleInput(ENTER);
    await coordinator.settled();
    expect(updates).toHaveLength(1);
    expect(readGlobalConfigValue("autoTrigger")).toBeUndefined();
    expect(header(tabs)).toMatch(/Branch\]? •|\[Branch\] •/);
  });

  it("rebuilds the Branch list on every visit", () => {
    const { tabs } = open();
    tabs.handleInput(LEFT);
    const first = activeList(tabs);
    tabs.handleInput(RIGHT);
    tabs.handleInput(LEFT);
    expect(activeList(tabs)).not.toBe(first);
  });
});

describe("lazy build", () => {
  it("builds a tab's list on first visit only and unsubscribes every built tab on close", () => {
    const coordinator = new GlobalSettingsCoordinator();
    let subscribed = 0;
    let unsubscribed = 0;
    const subscribe = coordinator.subscribe.bind(coordinator);
    coordinator.subscribe = (ids, listener) => {
      subscribed++;
      const off = subscribe(ids, listener);
      return () => {
        unsubscribed++;
        off();
      };
    };
    let closed = false;
    const { tabs } = open(coordinator, () => { closed = true; });
    expect(subscribed).toBe(1); // only the first tab
    tabs.handleInput(RIGHT);
    expect(subscribed).toBe(2);
    tabs.handleInput(LEFT);
    expect(subscribed).toBe(2); // revisit does not rebuild
    tabs.handleInput(ESC);
    expect(closed).toBe(true);
    expect(unsubscribed).toBeGreaterThanOrEqual(2);
    // Every registration is gone: a late write reaches no list.
    expect((coordinator as unknown as { listeners: Map<string, unknown> }).listeners.size).toBe(0);
  });
});

describe("changed mark", () => {
  it("marks a tab holding a stored value and clears it on reset", async () => {
    await writeGlobalConfigValue("mode", "fast");
    const { tabs, coordinator } = open();
    expect(header(tabs)).toContain("[Compaction] •");
    expect(header(tabs)).not.toContain("Models •");
    activeList(tabs).selectItem("mode");
    tabs.handleInput("r");
    await coordinator.settled();
    expect(header(tabs)).not.toContain("•");
  });
});

describe("width", () => {
  it("never renders a line wider than the terminal", () => {
    for (const width of [20, 40, 60, 80, 120]) {
      const { tabs } = open();
      for (let index = 0; index < 8; index++) {
        for (const line of tabs.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        tabs.handleInput(RIGHT);
      }
    }
  });
});

describe("footer spacing", () => {
  it("has exactly one blank line above the footer on every tab", () => {
    const { tabs } = open();
    for (let index = 0; index < 8; index++) {
      const lines = tabs.render(80).map((line) => stripTerminalSequences(line));
      const footer = lines.findIndex((line) => line.startsWith("←→/Tab tab"));
      expect(footer).toBeGreaterThan(1);
      expect(lines[footer - 1]).toBe("");
      expect(lines[footer - 2]).not.toBe("");
      tabs.handleInput(RIGHT);
    }
  });
});

describe("ignored-settings warning", () => {
  it("wraps at 80 columns so every key stays visible", () => {
    const { tabs } = open();
    tabs.notice = "⚠ 3 settings in settings.json ignored or converted: minContextPercent, scrubPii, backupEnabled. /smart-compact metrics has details.";
    const lines = tabs.render(80).map((line) => stripTerminalSequences(line));
    const shown = lines.join("|");
    for (const key of ["minContextPercent", "scrubPii", "backupEnabled"]) expect(shown).toContain(key);
    for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(80);
  });
});

describe("focus", () => {
  it("lets the host reach the editor inside the active tab", () => {
    const { tabs } = open();
    const controller = createSettingsController(tabs, tabs, () => { });
    controller.focused = true;
    activeList(tabs).selectItem("minContextPercent");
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
  const leaf = (list: unknown) => {
    let active = list as { submenuComponent?: unknown };
    while (active.submenuComponent) active = active.submenuComponent as typeof active;
    return active as unknown as SettingsList;
  };
  const text = (list: { render(width: number): readonly string[] }) => stripTerminalSequences(list.render(100).join("\n"));

  it("opens the tabs from Settings > Advanced and one Esc returns to Settings", () => {
    const home = createHomeList(options(), () => { }, () => { });
    home.selectItem("settings");
    home.handleInput(ENTER);
    leaf(home).selectItem("advanced");
    home.handleInput(ENTER);
    expect(text(home)).toContain("[Compaction]");
    home.handleInput(ESC);
    expect(text(home)).not.toContain("[Compaction]");
    expect(text(home)).toContain("How it runs");
    home.handleInput(ESC);
    expect(text(home)).toContain("Compact now");
  });

  it("keeps editors in the tabs working under Home", async () => {
    const home = createHomeList(options(), () => { }, () => { });
    home.selectItem("settings");
    home.handleInput(ENTER);
    leaf(home).selectItem("advanced");
    home.handleInput(ENTER);
    home.handleInput(RIGHT);
    expect(text(home)).toContain("[Models]");
    home.handleInput(LEFT);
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
  const leaf = (list: unknown) => {
    let active = list as { submenuComponent?: unknown };
    while (active.submenuComponent) active = active.submenuComponent as typeof active;
    return active as unknown as SettingsList;
  };

  it("settings tabs: the footer is the only hint and Esc closes", () => {
    let closed = 0;
    const { tabs } = open(new GlobalSettingsCoordinator(), () => { closed++; });
    const text = stripTerminalSequences(tabs.render(100).join("\n"));
    expect(text).not.toContain("↑↓ choose");
    expect(hint(tabs)).toBe("close");
    tabs.handleInput(ESC);
    expect(closed).toBe(1);
  });

  it("Home: Esc closes the home list, goes back from sub-lists and from the tabs", () => {
    let finished = 0;
    const home = createHomeList(options(), () => { finished++; }, () => { });
    expect(hint(home)).toBe("close");
    home.selectItem("settings");
    home.handleInput(ENTER);
    expect(hint(home)).toBe("back");
    leaf(home).selectItem("advanced");
    home.handleInput(ENTER);
    expect(hint(home)).toBe("back"); // tab footer, Esc returns to Settings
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

  it("a list opened from a tab goes back", () => {
    const { tabs } = open();
    for (let index = 0; index < 6; index++) tabs.handleInput(RIGHT);
    activeList(tabs).selectItem("limits");
    tabs.handleInput(ENTER);
    expect(hint(tabs)).toBe("back");
    leaf(tabs).selectItem("profiles");
    tabs.handleInput(ENTER);
    expect(hint(tabs)).toBe("back");
    // two lists deep, tab keys and r belong to the list, not to the tabs
    for (const key of [RIGHT, LEFT, TAB, SHIFT_TAB, "r"]) {
      tabs.handleInput(key);
      expect(header(tabs)).toContain("[Advanced]");
      expect(hint(tabs)).toBe("back");
    }
    tabs.handleInput(ESC);
    expect(hint(tabs)).toBe("back");
    tabs.handleInput(ESC);
    expect(stripTerminalSequences(tabs.render(100).join("\n"))).toContain("Tab tab");
  });

  // r must reach the nested list: the stored value is cleared, its sibling stays
  // The reset write is fire-and-forget (no settled hook), so poll with a bound instead of a fixed sleep.
  const resetDone = async (key: Parameters<typeof readGlobalConfigValue>[0]) => {
    for (let tries = 0; tries < 100 && readGlobalConfigValue(key) !== undefined; tries++) await Bun.sleep(5);
  };

  it("r resets the selected row two lists deep", async () => {
    const { tabs } = open();
    for (let index = 0; index < 6; index++) tabs.handleInput(RIGHT);
    await writeGlobalConfigValue("maxLlmCalls", 7);
    await writeGlobalConfigValue("maxLatencyMs", 90000);
    activeList(tabs).selectItem("limits");
    tabs.handleInput(ENTER);
    leaf(tabs).selectItem("maxLlmCalls");
    tabs.handleInput("r");
    await resetDone("maxLlmCalls");
    expect(readGlobalConfigValue("maxLlmCalls")).toBeUndefined();
    expect(readGlobalConfigValue("maxLatencyMs")).toBe(90000);
  });

  it("r resets the selected budget row four lists deep", async () => {
    const { tabs } = open();
    for (let index = 0; index < 6; index++) tabs.handleInput(RIGHT);
    const profile = MODE_POLICIES.thorough.profile;
    const budget = `profiles.${profile}.summaryBudgetTokens` as "profiles.light.summaryBudgetTokens";
    const sibling = `profiles.${profile}.keepRecentTokens` as "profiles.light.keepRecentTokens";
    await writeGlobalConfigValue(budget, 20000);
    await writeGlobalConfigValue(sibling, 8000);
    activeList(tabs).selectItem("limits");
    tabs.handleInput(ENTER);
    leaf(tabs).selectItem("profiles");
    tabs.handleInput(ENTER);
    leaf(tabs).selectItem("thorough");
    tabs.handleInput(ENTER);
    leaf(tabs).selectItem("summaryBudgetTokens");
    tabs.handleInput("r");
    await resetDone(budget);
    expect(readGlobalConfigValue(budget)).toBeUndefined();
    expect(readGlobalConfigValue(sibling)).toBe(8000);
    expect(header(tabs)).toContain("[Advanced]");
  });
});

describe("Branch tab status", () => {
  const lines = (tabs: SettingsTabs) => tabs.render(100).map((line) => stripTerminalSequences(line));

  it("shows only the description as subtitle, with or without an override", async () => {
    const { tabs, coordinator } = open();
    tabs.handleInput(LEFT);
    for (const _ of [0, 1]) {
      const shown = lines(tabs);
      expect(shown[2]).toBe("Overrides for this conversation branch only; saved settings stay unchanged.");
      expect(shown[3]).toBe("");
      expect(shown.join("\n")).not.toMatch(/overridden|follows global/);
      activeList(tabs).selectItem("autoTrigger");
      tabs.handleInput(ENTER);
      await coordinator.settled();
    }
  });

  it("marks the tab with a dot only while an override exists", async () => {
    const { tabs, coordinator } = open();
    tabs.handleInput(LEFT);
    expect(header(tabs)).toMatch(/\[Branch\]$/);
    activeList(tabs).selectItem("autoTrigger");
    tabs.handleInput(ENTER);
    await coordinator.settled();
    expect(header(tabs)).toMatch(/\[Branch\] •$/);
    activeList(tabs).selectItem("autoTrigger");
    tabs.handleInput("r");
    await coordinator.settled();
    expect(header(tabs)).toMatch(/\[Branch\]$/);
  });
});
