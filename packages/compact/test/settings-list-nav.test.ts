import { afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type ExtensionCommandContext, initTheme } from "@earendil-works/pi-coding-agent";
import { type SettingsList, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { fakeCustom } from "./fixtures.ts";
import { SmartSettingsList } from "../../shared/src/ui/settings-list.ts";
import { MODE_POLICIES } from "../src/app/mode-policy.ts";
import type { DesiredSmartCompactPolicy, SmartCompactPolicy } from "../src/app/smart-compact-policy.ts";
import {
  createSettingsController,
  createSettingsList,
  createSettingsMenu,
  GlobalSettingsCoordinator,
  showSmartCompactSettings,
} from "../src/ui/settings-overlay.ts";
import { loadConfig, readGlobalConfigValue, resetConfigCache, writeGlobalConfigValue } from "../../shared/src/utils/config.ts";
import { resetIssuesForTests } from "../../shared/src/utils/issues.ts";

const DOWN = "\x1b[B";
const ENTER = "\r";
const ESC = "\x1b";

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
    const fake = fakeCustom();
    void showSmartCompactSettings({
      ...ctx,
      ui: {
        notify: () => { },
        custom: fake.custom,
      },
    } as unknown as ExtensionCommandContext, policyHarness().policy);
    const lines = fake.component!.render(80).map((line) => stripTerminalSequences(line));
    const shown = lines.join("|");
    for (const key of ["minContextPercent", "scrubPii", "backupEnabled"]) expect(shown).toContain(key);
    for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(80);
  });
});

describe("extension-aware settings", () => {
  const screen = (rows = 24) => {
    let closed = 0;
    const fake = fakeCustom(rows, 100, () => { closed++; });
    const host = { ...ctx, ui: { notify: () => { }, custom: fake.custom } } as unknown as ExtensionCommandContext;
    return { fake, host, closed: () => closed };
  };
  const text = (component: { render(width: number): readonly string[] }) => stripTerminalSequences(component.render(100).join("\n"));
  const open = (extensions: object, category?: "context" | "memory") => {
    const s = screen();
    void showSmartCompactSettings(s.host, policyHarness().policy, new GlobalSettingsCoordinator(), () => { }, "back", extensions as never, category);
    return { ...s, component: s.fake.component! };
  };

  it("lists no Memory category without the Memory package", () => {
    expect(text(open({ session: {} }).component)).not.toContain("Memory");
    expect(text(open({ memory: {} }).component)).toContain("Memory");
  });

  it("opens the chosen category at once and Esc closes the whole screen", () => {
    const memory = open({ session: {}, memory: {} }, "memory");
    expect(text(memory.component)).toContain("Memory · All projects");
    expect(text(memory.component)).toContain("Memory store");
    memory.component.handleInput?.(ESC);
    expect(memory.closed()).toBe(1);
    const context = open({ session: {}, memory: {} }, "context");
    expect(text(context.component)).toContain("Context & navigation");
    expect(text(context.component)).toContain("Session navigation");
    context.component.handleInput?.(ESC);
    expect(context.closed()).toBe(1);
  });

  it("deep-links to Context without Session rows but with cleanup", () => {
    const shown = text(open({ memory: {} }, "context").component);
    expect(shown).toContain("Automatic cleanup");
    expect(shown).not.toContain("Session navigation");
    expect(shown).not.toContain("Context & navigation");
    expect(text(open({}).component)).not.toContain("Context & navigation");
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

describe("Esc hints state what Esc does", () => {
  const hint = (component: { render(width: number): readonly string[] }) =>
    stripTerminalSequences(component.render(100).join("\n")).match(/(?:choose · Enter (?:select|open) · |Enter change\/open · r reset · )Esc (\w+)/)?.[1];
  it("the settings screen closes on Esc", () => {
    let closed = 0;
    const fake = fakeCustom(24, 80, () => { closed++; });
    void showSmartCompactSettings({
      ...ctx,
      ui: {
        notify: () => { },
        custom: fake.custom,
      },
    } as unknown as ExtensionCommandContext, policyHarness().policy);
    expect(hint(fake.component!)).toBe("close");
    fake.component!.handleInput?.(ESC);
    expect(closed).toBe(1);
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

const CATEGORIES = [
  "This session",
  "Compaction",
  "Models & budgets",
  "Agent",
  "Context & navigation",
  "Memory",
  "Privacy & storage",
];

function menu(coordinator = new GlobalSettingsCoordinator(), onClose = () => { }) {
  const harness = policyHarness();
  const opened = createSettingsMenu({ policy: harness.policy, ctx, coordinator }, onClose, { maxVisible: 100 });
  return { ...opened, coordinator, ...harness };
}

const plain = (component: { render(width: number): readonly string[] }, width = 100) =>
  stripTerminalSequences(component.render(width).join("\n"));
const itemsOf = (list: unknown) => (list as { items: Array<{ id: string; label: string; currentValue: string }> }).items;
const page = (list: unknown) => (list as { submenuComponent: { submenuComponent: SmartSettingsList } }).submenuComponent.submenuComponent;
const hintOf = (list: unknown, id: string | undefined) => {
  const hint = (list as { hint?: string | ((id: string | undefined) => string) }).hint;
  return typeof hint === "function" ? hint(id) : hint;
};

describe("settings main page", () => {
  it("shows the seven groups, not the flat rows", () => {
    const { list } = menu();
    expect(itemsOf(list).map((item) => item.label)).toEqual(CATEGORIES);
    const shown = plain(list);
    expect(shown).not.toContain("Automatic compaction");
    expect(shown).not.toContain("Footer status");
  });

  it("opens a group on Enter and goes back on Esc without closing", () => {
    let closed = 0;
    const { list } = menu(undefined, () => closed++);
    list.selectItem("category:compaction");
    list.handleInput(ENTER);
    expect(plain(list)).toContain("Automatic compaction");
    list.handleInput(ESC);
    expect(closed).toBe(0);
    expect(plain(list)).toContain("Models & budgets");
    list.handleInput(ESC);
    expect(closed).toBe(1);
  });

  it("keeps every flat row reachable in exactly one group, presets and budgets included", () => {
    const { list } = menu();
    const flat = itemsOf(createSettingsList({ policy: policyHarness().policy, ctx }, () => { }, { maxVisible: 100 })).map((item) => item.id);
    const seen: string[] = [];
    for (const item of itemsOf(list)) {
      list.selectItem(item.id);
      list.handleInput(ENTER);
      seen.push(...itemsOf(page(list)).map((row) => row.id));
      list.handleInput(ESC);
    }
    expect(seen.slice().sort()).toEqual(flat.slice().sort());
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toEqual(expect.arrayContaining(["preset", "routing", "thorough", "balanced", "fast"]));
  });

  it("states the scope: this branch for This session, all projects elsewhere", () => {
    const { list } = menu();
    list.selectItem("category:session");
    list.handleInput(ENTER);
    expect(plain(list)).toContain("This conversation branch");
    list.handleInput(ESC);
    list.selectItem("category:privacy");
    list.handleInput(ENTER);
    expect(plain(list)).toContain("All projects");
  });

  it("never renders a line wider than the terminal on the main page or in a group", () => {
    for (const width of [20, 40, 80]) {
      const { list } = menu();
      for (const item of itemsOf(list)) {
        list.selectItem(item.id);
        list.handleInput(ENTER);
        for (const line of list.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        list.handleInput(ESC);
      }
      for (const line of list.render(width)) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
    }
  });
});

describe("selection through levels", () => {
  it("restores the group row and the page row after Esc, even from a deep editor", () => {
    const { list } = menu();
    list.selectItem("category:agent");
    list.handleInput(ENTER);
    const agent = page(list);
    agent.selectItem("maxLlmCalls");
    list.handleInput(ENTER); // inline editor
    expect(plain(list)).toContain("Enter save");
    list.handleInput(ESC); // editor
    expect((page(list) as SmartSettingsList).selectedId()).toBe("maxLlmCalls");
    list.handleInput(ESC); // group
    expect((list as SmartSettingsList).selectedId()).toBe("category:agent");
    list.handleInput(ENTER);
    expect((page(list) as SmartSettingsList).selectedId()).toBe("maxLlmCalls");
  });

  it("goes back one level from a preset list opened inside a group", () => {
    const { list } = menu();
    list.selectItem("category:compaction");
    list.handleInput(ENTER);
    page(list).selectItem("preset");
    list.handleInput(ENTER);
    expect(plain(list)).toContain("Fully automatic");
    list.handleInput(ESC);
    expect(plain(list)).toContain("Automatic compaction");
    expect((page(list) as SmartSettingsList).selectedId()).toBe("preset");
  });

  it("keeps the focus chain so the host reaches the editor in a group", () => {
    const { list } = menu();
    list.selectItem("category:agent");
    list.handleInput(ENTER);
    page(list).selectItem("maxLlmCalls");
    list.handleInput(ENTER);
    expect(leaf(list)).not.toBe(list);
  });
});

describe("saving from a group", () => {
  it("writes a global choice through the shared coordinator and marks it as changed", async () => {
    const { list, coordinator } = menu();
    list.selectItem("category:privacy");
    list.handleInput(ENTER);
    page(list).selectItem("scrubPii");
    list.handleInput(ENTER);
    await coordinator.settled();
    expect(readGlobalConfigValue("scrubPii")).not.toBeUndefined();
    expect(plain(list)).toMatch(/Scrub personal data •/);
    list.handleInput("r");
    await coordinator.settled();
    expect(readGlobalConfigValue("scrubPii")).toBeUndefined();
    expect(plain(list)).not.toMatch(/Scrub personal data •/);
  });

  it("writes a This session row to the branch policy only", async () => {
    const { list, updates } = menu();
    list.selectItem("category:session");
    list.handleInput(ENTER);
    page(list).selectItem("session:autoTrigger");
    list.handleInput(ENTER);
    expect(updates).toHaveLength(1);
    expect(readGlobalConfigValue("autoTrigger")).toBeUndefined();
    list.handleInput("r");
    expect(plain(list)).toMatch(/→ Automatic compaction\s+inherits/);
  });

  it("shows a changed count on the main page and refreshes it after a save", async () => {
    await writeGlobalConfigValue("mode", "fast");
    const { list, coordinator } = menu();
    const row = () => itemsOf(list).find((item) => item.id === "category:compaction")!.currentValue;
    expect(row()).toContain("1");
    list.selectItem("category:compaction");
    list.handleInput(ENTER);
    page(list).selectItem("mode");
    list.handleInput("r");
    await coordinator.settled();
    expect(row()).not.toContain("1");
  });

  it("counts saved model budget overrides on the group row", async () => {
    await writeGlobalConfigValue("profiles.light.summaryBudgetTokens", 2400);
    const { list } = menu();
    expect(itemsOf(list).find(item => item.id === "category:models")!.currentValue).toBe("1 changed");
  });

  it("cannot reset a group's own row with r", () => {
    const { list } = menu();
    list.selectItem("category:agent");
    list.handleInput("r");
    expect(plain(list)).toContain("Agent");
  });

  it("applies a preset inside Compaction in one save and refreshes the row", async () => {
    const { list } = menu();
    list.selectItem("category:compaction");
    list.handleInput(ENTER);
    page(list).selectItem("preset");
    list.handleInput(ENTER);
    const sub = leaf(list);
    sub.selectItem("automatic");
    sub.handleInput(ENTER);
    await Bun.sleep(30);
    expect(itemsOf(page(list)).find((item) => item.id === "preset")!.currentValue).toContain("Fully automatic");
  });
});

describe("hints", () => {
  it("name reset and the changed mark only where they apply", () => {
    const { list } = menu();
    expect(hintOf(list, "category:agent")).toBeDefined();
    expect(hintOf(list, "category:agent")).not.toMatch(/\br\b|•/);
    list.selectItem("category:session");
    list.handleInput(ENTER);
    const session = hintOf(page(list), "session:autoTrigger")!;
    expect(session).toContain("r ");
    expect(session).toContain("inherit");
    expect(session).not.toContain("•");
    list.handleInput(ESC);
    list.selectItem("category:privacy");
    list.handleInput(ENTER);
    const global = hintOf(page(list), "scrubPii")!;
    expect(global).toContain("r ");
    expect(global).toContain("•");
    for (const id of ["retention:backup", "retention:cache"]) expect(hintOf(page(list), id)).not.toMatch(/\br\b|•/);
  });

  it("no preset, routing or budget row advertises reset", () => {
    const { list } = menu();
    list.selectItem("category:models");
    list.handleInput(ENTER);
    for (const id of ["routing", "thorough", "balanced", "fast"]) expect(hintOf(page(list), id)).not.toMatch(/\br\b|•/);
  });
});

describe("lifecycle", () => {
  const listeners = (coordinator: GlobalSettingsCoordinator) =>
    (coordinator as unknown as { listeners: Map<string, unknown> }).listeners.size;

  it("subscribes once for every group and releases on close, also when disposed twice", () => {
    const { list, coordinator, dispose } = menu();
    expect(listeners(coordinator)).toBeGreaterThan(0);
    list.selectItem("category:agent");
    list.handleInput(ENTER);
    list.handleInput(ESC);
    expect(listeners(coordinator)).toBeGreaterThan(0);
    list.handleInput(ESC);
    expect(listeners(coordinator)).toBe(0);
    dispose();
    dispose();
    expect(listeners(coordinator)).toBe(0);
  });

  it("the settings screen releases its subscriptions when the host closes it", async () => {
    const coordinator = new GlobalSettingsCoordinator();
    const fake = fakeCustom(24, 80);
    const shown = showSmartCompactSettings({
      ...ctx,
      ui: { notify: () => { }, custom: fake.custom },
    } as unknown as ExtensionCommandContext, policyHarness().policy, coordinator);
    expect(listeners(coordinator)).toBeGreaterThan(0);
    fake.component!.handleInput?.(ESC);
    await shown;
    expect(listeners(coordinator)).toBe(0);
  });

  it("resizes every opened group when the terminal changes", () => {
    const fit = spyOn(SmartSettingsList.prototype, "setMaxVisible");
    try {
      const { list, resize } = menu();
      list.selectItem("category:agent");
      list.handleInput(ENTER);
      fit.mockClear();
      resize(7, 12);
      const calls = fit.mock.calls.map(([count]) => count);
      expect(calls.length).toBeGreaterThanOrEqual(2);
      expect(new Set(calls)).toEqual(new Set([7]));
      list.handleInput(ESC);
      list.selectItem("category:memory");
      list.handleInput(ENTER);
      expect(fit.mock.calls.at(-1)?.[0]).toBe(7); // a page opened later gets the last size
    } finally {
      fit.mockRestore();
    }
  });

  it("keeps the selected value and shortcuts visible in a short group", async () => {
    await writeGlobalConfigValue("autoTrigger", false);
    const fake = fakeCustom(16, 60);
    void showSmartCompactSettings({
      ...ctx,
      ui: { notify: () => { }, custom: fake.custom },
    } as unknown as ExtensionCommandContext, policyHarness().policy);
    const screen = fake.component!;
    for (const input of [DOWN, ENTER, DOWN, DOWN]) screen.handleInput?.(input);
    const lines = screen.render(60).map(line => stripTerminalSequences(line));
    expect(lines.length).toBeLessThanOrEqual(13);
    expect(lines.join("\n")).toContain("→ Start when");
    expect(lines.join("\n")).toContain("When idle");
    expect(lines.at(-1)).toContain("Esc back");
  });

  it("resizes the open model picker without losing its filter or selection", () => {
    const models = Array.from({ length: 24 }, (_, i) => ({ provider: "vendor", id: "m" + i, name: "Model " + i }));
    const { list, resize } = createSettingsMenu({
      policy: policyHarness().policy, ctx: { ...ctx, modelRegistry: { getAvailable: () => models } } as unknown as ExtensionCommandContext,
    }, () => {});
    list.selectItem("category:models");
    list.handleInput(ENTER);
    page(list).selectItem("summaryModel");
    list.handleInput(ENTER);
    for (const key of ["m", "1", DOWN]) list.handleInput(key);
    const before = plain(list, 60);
    expect(before).toContain("vendor/m10");
    resize(4, 11);
    const short = plain(list, 60);
    expect(short.split("\n").length).toBeLessThanOrEqual(11);
    expect(short).toContain("vendor/m10");
    expect(short).not.toContain("vendor/m0 ");
    expect(short).toContain("Esc cancel");
    resize(20, 32);
    expect(plain(list, 60)).toBe(before);
  });

  it("the settings screen follows the terminal height on render", () => {
    const fit = spyOn(SmartSettingsList.prototype, "setMaxVisible");
    try {
      const fake = fakeCustom(40, 100);
      void showSmartCompactSettings({
        ...ctx,
        ui: { notify: () => { }, custom: fake.custom },
      } as unknown as ExtensionCommandContext, policyHarness().policy);
      fake.component!.render(100);
      expect(fit.mock.calls.map(([count]) => count)).toContain(20);
    } finally {
      fit.mockRestore();
    }
  });
});

describe("group rows", () => {
  it("builds one group's rows with the same ids and callbacks", async () => {
    const { list: root, coordinator } = menu();
    root.selectItem("category:privacy");
    root.handleInput(ENTER);
    const list = page(root);
    const ids = itemsOf(list).map((item) => item.id);
    expect(ids).toEqual(expect.arrayContaining(["scrubSecrets", "scrubPii", "backupEnabled", "retention:cache"]));
    expect(ids).not.toContain("mode");
    list.selectItem("scrubSecrets");
    list.handleInput(ENTER);
    await coordinator.settled();
    expect(readGlobalConfigValue("scrubSecrets")).not.toBeUndefined();
  });
});
