import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type ExtensionCommandContext,
  initTheme,
} from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER } from "@earendil-works/pi-tui";
import type { SettingsList } from "@earendil-works/pi-tui";
import {
  complexConfigPaths,
  LIMIT_SETTINGS,
  modelSettingsItems,
  profileBudgetsList,
} from "../src/ui/settings-complex.ts";
import {
  createSettingsController,
  createSettingsTabs,
  settingsCategoryItems,
} from "../src/ui/settings-overlay.ts";
import {
  readGlobalConfigValue,
  resetConfigCache,
  writeGlobalConfigValue,
} from "../../shared/src/utils/config.ts";

const originalHome = process.env.HOME;
let home = "";
let renders = 0;

beforeAll(() => initTheme("dark", false));

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "settings-complex-"));
  process.env.HOME = home;
  fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
  renders = 0;
  resetConfigCache();
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  resetConfigCache();
});

function context(models: Array<{ provider: string; id: string; name: string }> = []) {
  return {
    modelRegistry: {
      getAvailable: () =>
        models.map((model) => ({
          ...model,
          api: "test",
          baseUrl: "",
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100_000,
          maxTokens: 10_000,
        })),
    },
    ui: { notify: () => {} },
  } as unknown as ExtensionCommandContext;
}

async function settleActive(component: unknown): Promise<void> {
  let active = component as {
    submenuComponent?: unknown;
    settled?: () => Promise<void>;
  };
  while (active?.submenuComponent) {
    active = active.submenuComponent as typeof active;
  }
  await active?.settled?.();
}

describe("complex settings coverage", () => {
  it("covers every remaining top-level and nested profile setting", () => {
    expect(complexConfigPaths()).toEqual([
      "summaryModel",
      "segmentationModel",
      "verificationModel",
      "minContextPercent",
      "maxContextTokens",
      "maxLlmCalls",
      "maxLlmInputTokens",
      "maxLatencyMs",
      "autoTriggerTimeoutMs",
      "codexMaxCallMs",
      "pendingTtlMs",
      "backupDir",
      "pinPaths",
      "hindsightBaseUrl",
      "hindsightBankId",
      "hindsightApiKeyEnv",
      "hindsightTimeoutMs",
      "profiles.light.summaryBudgetTokens",
      "profiles.light.keepRecentTokens",
      "profiles.light.minChunkTokens",
      "profiles.light.maxChunkTokens",
      "profiles.light.singlePassMaxTokens",
      "profiles.light.batchMaxTokens",
      "profiles.balanced.summaryBudgetTokens",
      "profiles.balanced.keepRecentTokens",
      "profiles.balanced.minChunkTokens",
      "profiles.balanced.maxChunkTokens",
      "profiles.balanced.singlePassMaxTokens",
      "profiles.balanced.batchMaxTokens",
      "profiles.aggressive.summaryBudgetTokens",
      "profiles.aggressive.keepRecentTokens",
      "profiles.aggressive.minChunkTokens",
      "profiles.aggressive.maxChunkTokens",
      "profiles.aggressive.singlePassMaxTokens",
      "profiles.aggressive.batchMaxTokens",
    ]);

  });
});

describe("model settings", () => {
  it("filters available models and persists provider/model IDs", async () => {
    const ctx = context([
      { provider: "zeta", id: "writer", name: "Writer" },
      { provider: "alpha", id: "reasoner", name: "Reasoner" },
    ]);
    const item = modelSettingsItems(ctx, () => renders++)[0];
    const selector = item.submenu?.("default", () => {});
    selector?.handleInput?.("alpha/reasoner");
    expect(selector?.render(100).join("\n")).toContain("Reasoner");
    expect(selector?.render(100).join("\n")).not.toContain("Writer");
    expect(selector?.render(35).join("\n")).toContain("alpha/reasoner");
    selector?.handleInput?.("\r");
    await settleActive(selector);

    expect(readGlobalConfigValue("summaryModel")).toBe("alpha/reasoner");
    expect(item.currentValue).toBe("alpha/reasoner");
    expect(renders).toBeGreaterThan(0);
  });

  it("refreshes the configured model each time the editor opens", async () => {
    const ctx = context([
      { provider: "alpha", id: "reasoner", name: "Reasoner" },
    ]);
    const item = modelSettingsItems(ctx, () => {})[0];
    await writeGlobalConfigValue("summaryModel", "alpha/reasoner");
    const selector = item.submenu?.("default", () => {});

    expect(item.currentValue).toBe("alpha/reasoner");
    expect(selector?.render(35).join("\n")).toContain("alpha/reasoner");
  });

  it("propagates host focus to the active nested search input", () => {
    const ctx = context([
      { provider: "alpha", id: "reasoner", name: "Reasoner" },
    ]);
    const policy = {
      snapshot: () => ({
        agentToolAccess: "inherit",
        agentToolEnabled: true,
        autoTrigger: true,
        showStatus: true,
      }),
      branchOverrides: () => ({}),
    } as any;
    const tabs = createSettingsTabs(policy, ctx, { fg: (_color, text) => text, bold: (text) => text }, () => {});
    const controller = createSettingsController(tabs, tabs, () => {});
    controller.focused = true;
    controller.handleInput?.("\x1b[C"); // Models tab
    (tabs.submenuComponent as SettingsList).selectItem("summaryModel");
    controller.handleInput?.("\r");

    expect(controller.render(80).join("\n")).toContain(CURSOR_MARKER);
  });

  it("keeps an unavailable configured model visible and resettable", async () => {
    await writeGlobalConfigValue("summaryModel", "offline/missing");
    const item = modelSettingsItems(context(), () => {})[0];
    const selector = item.submenu?.("offline/missing", () => {});
    expect(selector?.render(100).join("\n")).toContain(
      "Configured model is currently unavailable",
    );
    selector?.handleInput?.("\x1b[A");
    selector?.handleInput?.("\r");
    await settleActive(selector);
    expect(readGlobalConfigValue("summaryModel")).toBeUndefined();
  });

  it("cancels the model picker with the default cancel keys, Esc and Ctrl+C", () => {
    for (const key of ["\x1b", "\x03"]) {
      let closed = false;
      const selector = modelSettingsItems(context(), () => {})[0].submenu?.("", () => { closed = true; });
      selector?.handleInput?.(key);
      expect(closed).toBe(true);
    }
  });
});

const branchPolicy = {
  snapshot: () => ({
    agentToolAccess: "inherit",
    agentToolEnabled: true,
    autoTrigger: true,
    showStatus: true,
  }),
  branchOverrides: () => ({}),
} as any;

/** Open a category (optionally a nested submenu row) and select a row. */
function openList(categoryId: string, path: string[], render: () => void = () => {}): SettingsList {
  const category = settingsCategoryItems(branchPolicy, context(), render).find(
    (item) => item.id === categoryId,
  )!;
  let list = category.submenu?.("", () => {}) as SettingsList;
  for (const [index, id] of path.entries()) {
    list.selectItem(id);
    if (index < path.length - 1) {
      list.handleInput("\r");
      list = (list as unknown as { submenuComponent: SettingsList }).submenuComponent;
    }
  }
  return list;
}

describe("validated input settings", () => {
  it("rejects invalid numeric input without writing and accepts decimals where valid", async () => {
    const list = openList("compaction", ["minContextPercent"], () => renders++);
    list?.handleInput?.("\r");
    list?.handleInput?.("101");
    list?.handleInput?.("\r");
    expect(list?.render(100).join("\n")).toContain("0–100");
    expect(readGlobalConfigValue("minContextPercent")).toBeUndefined();

    list?.handleInput?.("\x15");
    list?.handleInput?.("75.5");
    list?.handleInput?.("\r");
    await settleActive(list);
    expect(readGlobalConfigValue("minContextPercent")).toBe(75.5);
  });

  it("requires an absolute backup directory and deduplicates pinned paths", async () => {
    await writeGlobalConfigValue("backupEnabled", true);
    const list = openList("privacy", ["backupDir"]);
    list?.handleInput?.("\r");
    list?.handleInput?.("relative/backups");
    list?.handleInput?.("\r");
    expect(list?.render(100).join("\n")).toContain("absolute path");
    expect(readGlobalConfigValue("backupDir")).toBeUndefined();
    list?.handleInput?.("\x1b");

    const pins = openList("hygiene", ["pinPaths"]);
    pins.handleInput("\r");
    pins.handleInput("src/a.ts, src/a.ts, docs/b.md");
    pins.handleInput("\r");
    await settleActive(pins);
    expect(readGlobalConfigValue("pinPaths")).toEqual([
      "src/a.ts",
      "docs/b.md",
    ]);
  });

  it("surfaces cross-field profile invariants and persists a valid budget", async () => {
    const profileList = openList("advanced", ["limits", "profiles", "thorough"]);
    profileList?.handleInput?.("\r");
    for (let index = 0; index < 3; index++) profileList?.handleInput?.("\x1b[B");
    profileList?.handleInput?.("\r");
    profileList?.handleInput?.("40000");
    profileList?.handleInput?.("\r");
    await settleActive(profileList);
    expect(profileList?.render(100).join("\n")).toContain(
      "Invalid smartCompact setting",
    );
    expect(
      readGlobalConfigValue("profiles.light.maxChunkTokens"),
    ).toBeUndefined();

    profileList?.handleInput?.("\x15");
    profileList?.handleInput?.("20000");
    profileList?.handleInput?.("\r");
    await settleActive(profileList);
    expect(readGlobalConfigValue("profiles.light.maxChunkTokens")).toBe(
      20_000,
    );
  });

  it("updates a mode row after its budgets change and reports a failed reset", async () => {
    const errors: string[] = [];
    const modes = profileBudgetsList(() => {}, () => {}, writeGlobalConfigValue, (message) => errors.push(message));
    modes.selectItem("thorough");
    modes.handleInput("\r");
    modes.handleInput("\r");
    modes.handleInput("20000");
    modes.handleInput("\r");
    await settleActive(modes);
    modes.handleInput("\x1b");
    expect(modes.render(100).join("\n")).toMatch(/Thorough.*1 changed/);

    const failing = profileBudgetsList(() => {}, () => {}, async () => {
      throw new Error("settings.json is read-only\n    at write (settings.ts:1)");
    }, (message) => errors.push(message));
    failing.selectItem("thorough");
    failing.handleInput("\r");
    failing.handleInput("r");
    await Bun.sleep(0);
    expect(errors).toEqual(["settings.json is read-only"]);
  });
});

describe("experimental limit marks", () => {
  it("marks the stuck-call timeout only", () => {
    const label = (id: string) => LIMIT_SETTINGS.find((setting) => setting.id === id)!.label;
    expect(label("codexMaxCallMs")).toStartWith("Exp · ");
    expect(label("pendingTtlMs")).not.toStartWith("Exp · ");
  });
});
