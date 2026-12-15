import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DEFAULT_CONFIG, PROFILES } from "../../shared/src/constants.ts";
import { recentIssues, resetIssuesForTests } from "../../shared/src/utils/issues.ts";
import {
  loadConfig,
  resetConfigCache,
  writeGlobalConfigValue,
} from "../../shared/src/utils/config.ts";

const originalHome = process.env.HOME;
let home = "";
let settings = "";

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "smart-compact-config-"));
  process.env.HOME = home;
  const agentDir = path.join(home, ".pi", "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  settings = path.join(agentDir, "settings.json");
  resetConfigCache();
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  resetConfigCache();
});

function writeSettings(value: unknown): void {
  fs.writeFileSync(settings, JSON.stringify(value));
  resetConfigCache();
}

describe("loadConfig", () => {
  // [key, a stored value that differs from the removed key's last default, that default]
  const REMOVED_KEYS: Array<[string, unknown, unknown]> = [
    ["compactionEngines", ["native", "eesv"], ["eesv"]],
    ["telemetryChannel", "canary", "stable"],
    ["contextGraphEnabled", false, true],
    ["profile", "aggressive", "balanced"],
    ["autoTrimBreakEvenRequests", 10, 24],
    ["autoTrimMinSavingChars", 0, 16_384],
    ["hindsightRecallMaxTokens", 512, 2048],
    ["contextAnchorCacheEnabled", false, true],
    ["contextAnchorStatusEnabled", false, true],
    ["contextGuidanceEnabled", false, true],
    ["hindsightLocalFallback", "on-failure", undefined],
    ["pendingFingerprintTtlMs", 120_000, 0],
    ["codexMaxCallMs", 25_000, 0],
    ["focusWeighting", false, true],
    ["contextPressureOnly", false, true],
    ["visualArchiveEnabled", true, false],
    ["providerContextEditing", "tool-results", "off"],
    ["promptCacheRoutingEnabled", true, false],
    ["adaptiveDamageFeedback", true, false],
    ["onlineDamageMonitor", false, true],
    ["verificationModel", "anthropic/claude-sonnet", null],
    ["zeroCallEnabled", false, true],
  ];

  for (const [key, changed, original] of REMOVED_KEYS) {
    it(`drops the removed ${key} setting, warning only for a non-default value`, () => {
      for (const [value, warns] of [[changed, true], [original, false]] as const) {
        resetIssuesForTests();
        writeSettings({ smartCompact: { [key]: value, mode: "fast" } });
        const before = fs.readFileSync(settings, "utf8");
        const config = loadConfig() as unknown as Record<string, unknown>;
        expect(config.mode).toBe("fast");
        expect(key in config).toBe(false);
        expect(fs.readFileSync(settings, "utf8")).toBe(before);
        expect(recentIssues().filter((i) => i.key === "config." + key)).toHaveLength(warns ? 1 : 0);
      }
    });
  }

  it.each(["[]", '{"smartCompact":null}'])("reports an invalid settings shape once per file version: %s", raw => {
    resetIssuesForTests();
    fs.writeFileSync(settings, raw);
    expect(loadConfig().memoryConfigError).toBeDefined();
    expect(loadConfig().memoryConfigError).toBeDefined();
    expect(recentIssues().map(issue => issue.count)).toEqual([1]);
  });

  it("distinguishes a missing file from a broken link and recovers after repair", () => {
    expect(loadConfig().memoryConfigError).toBeUndefined();
    const real = path.join(home, "dotfiles.json");
    fs.symlinkSync(real, settings);
    expect(loadConfig().memoryConfigError).toContain("settings.json");
    fs.writeFileSync(real, JSON.stringify({ smartCompact: { mode: "fast", memoryBackend: "unknown" } }));
    expect(loadConfig().mode).toBe("fast");
    expect(loadConfig().memoryConfigError).toContain("memoryBackend");
    fs.writeFileSync(real, JSON.stringify({ smartCompact: { memoryBackend: "hindsight" } }));
    expect(loadConfig().memoryConfigError).toBeUndefined();
    expect(loadConfig().memoryBackend).toBe("hindsight");
  });

  it("defaults the memory backend to mnemopi", () => {
    expect(DEFAULT_CONFIG.memoryBackend).toBe("mnemopi");
  });

  it("maps a stored local memory backend to mnemopi with a warning", () => {
    resetIssuesForTests();
    writeSettings({ smartCompact: { memoryBackend: "local" } });
    expect(loadConfig().memoryBackend).toBe("mnemopi");
    const issue = recentIssues().find((i) => i.key === "config.memoryBackend");
    expect(issue?.message).toContain("Mnemopi");
  });

  it("keeps a stored hindsight memory backend", () => {
    writeSettings({ smartCompact: { memoryBackend: "hindsight" } });
    expect(loadConfig().memoryBackend).toBe("hindsight");
  });

  it("falls back safely when the settings root is not an object", () => {
    writeSettings(["unexpected"]);
    const config = loadConfig();
    expect(config.mode).toBe("auto");
    expect(config.profiles.balanced).toEqual(PROFILES.balanced);
  });

  it("falls back safely when smartCompact is not an object", () => {
    writeSettings({ smartCompact: ["unexpected"] });
    const config = loadConfig();
    expect(config.mode).toBe("auto");
    expect(config.autoTrigger).toBe(true);
  });

  it("does not fall through to the legacy key when the canonical key is null", () => {
    writeSettings({
      smartCompact: null,
      semanticCompact: { autoTrigger: false },
    });
    expect(loadConfig().autoTrigger).toBe(true);
  });

  it("deep-merges partial profile overrides with built-in values", () => {
    writeSettings({
      smartCompact: {
        profiles: { balanced: { summaryBudgetTokens: 7_000 } },
      },
    });
    const config = loadConfig();
    expect(config.profiles.balanced).toEqual({
      ...PROFILES.balanced,
      summaryBudgetTokens: 7_000,
    });
    expect(config.profiles.light).toEqual(PROFILES.light);
  });

  it("drops removed per-profile chunk sizes, warning only for a non-default value", () => {
    for (const [key, oldDefault] of [
      ["minChunkTokens", 500],
      ["maxChunkTokens", 8000],
    ] as const) {
      for (const [value, warns] of [[oldDefault, false], [30_000, true]] as const) {
        resetIssuesForTests();
        writeSettings({ smartCompact: { profiles: { balanced: { [key]: value } } } });
        const config = loadConfig();
        expect(config.profiles.balanced).toEqual(PROFILES.balanced);
        expect(recentIssues().filter((i) => i.key === "config.profiles.balanced." + key)).toHaveLength(warns ? 1 : 0);
      }
    }
  });

  it("uses Fast for a legacy aggressive profile unless mode is explicit, preserving budgets and stored settings", () => {
    for (const [mode, expected] of [[undefined, "fast"], ["auto", "auto"], ["thorough", "thorough"]] as const) {
      writeSettings({
        smartCompact: {
          profile: "aggressive",
          ...(mode === undefined ? {} : { mode }),
          profiles: { aggressive: { keepRecentTokens: 7_000 } },
        },
      });
      const before = fs.readFileSync(settings, "utf8");
      const config = loadConfig();
      expect(config.mode).toBe(expected);
      expect("profile" in config).toBe(false);
      expect(config.profiles.aggressive.keepRecentTokens).toBe(7_000);
      expect(fs.readFileSync(settings, "utf8")).toBe(before);
    }
  });

  it("isolates cached and default nested values from caller mutation", () => {
    writeSettings({});
    const first = loadConfig();
    first.profiles.balanced.summaryBudgetTokens = 999;
    first.pinPaths.push("mutated");

    const cached = loadConfig();
    expect(cached.profiles.balanced.summaryBudgetTokens).toBe(
      PROFILES.balanced.summaryBudgetTokens,
    );
    expect(cached.pinPaths).toEqual([]);

    resetConfigCache();
    const reloaded = loadConfig();
    expect(reloaded.profiles.balanced).toEqual(PROFILES.balanced);
    expect(reloaded.pinPaths).toEqual([]);
  });
});

describe("writeGlobalConfigValue", () => {
  it("writes through a symlinked settings.json and drops the legacy alias key", async () => {
    const dotfiles = path.join(home, "dotfiles-settings.json");
    fs.writeFileSync(dotfiles, JSON.stringify({ semanticCompact: { showStatus: false } }));
    fs.symlinkSync(dotfiles, settings);
    resetConfigCache();
    await writeGlobalConfigValue("mode", "thorough");
    expect(fs.lstatSync(settings).isSymbolicLink()).toBe(true);
    const stored = JSON.parse(fs.readFileSync(dotfiles, "utf8"));
    expect(stored.smartCompact.mode).toBe("thorough");
    expect(stored.smartCompact.showStatus).toBe(false);
    expect(stored.semanticCompact).toBeUndefined();
  });

  it("writes through a dangling settings.json symlink instead of replacing it", async () => {
    const dotfiles = path.join(home, "dotfiles-new-settings.json");
    fs.symlinkSync(dotfiles, settings);
    resetConfigCache();
    await writeGlobalConfigValue("mode", "thorough");
    expect(fs.lstatSync(settings).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(dotfiles, "utf8")).smartCompact.mode).toBe("thorough");
  });

  it("preserves unrelated root and smartCompact keys", async () => {
    writeSettings({
      theme: "dark",
      anotherExtension: { enabled: true },
      smartCompact: {
        autoTrigger: "invalid-but-unrelated",
        futureOption: "preserve-me",
        profiles: {
          balanced: { futureBudget: 123 },
          futureProfile: { futureBudget: 456 },
        },
      },
    });

    const effective = await writeGlobalConfigValue("mode", "thorough");
    expect(effective.mode).toBe("thorough");
    expect(JSON.parse(fs.readFileSync(settings, "utf8"))).toEqual({
      theme: "dark",
      anotherExtension: { enabled: true },
      smartCompact: {
        autoTrigger: "invalid-but-unrelated",
        futureOption: "preserve-me",
        profiles: {
          balanced: { futureBudget: 123 },
          futureProfile: { futureBudget: 456 },
        },
        mode: "thorough",
      },
    });
  });

  it("writes and removes a nested profile override", async () => {
    await writeGlobalConfigValue(
      "profiles.balanced.summaryBudgetTokens",
      7_000,
    );
    expect(loadConfig().profiles.balanced.summaryBudgetTokens).toBe(7_000);

    await writeGlobalConfigValue(
      "profiles.balanced.summaryBudgetTokens",
      undefined,
    );
    const root = JSON.parse(fs.readFileSync(settings, "utf8"));
    expect(root.smartCompact.profiles).toBeUndefined();
    expect(loadConfig().profiles.balanced.summaryBudgetTokens).toBe(
      PROFILES.balanced.summaryBudgetTokens,
    );
  });

  it("rejects invalid values without changing the file", async () => {
    writeSettings({ smartCompact: { mode: "balanced" } });
    const before = fs.readFileSync(settings, "utf8");
    await expect(writeGlobalConfigValue("mode", "invalid")).rejects.toThrow(
      "Invalid smartCompact setting: mode",
    );
    expect(fs.readFileSync(settings, "utf8")).toBe(before);
  });

  it("rejects unknown runtime paths before property lookup", async () => {
    writeSettings({ smartCompact: {} });
    await expect(
      writeGlobalConfigValue(
        "profiles.__proto__.summaryBudgetTokens" as any,
        7_000,
      ),
    ).rejects.toThrow("Unknown smartCompact setting path");
    expect(({} as Record<string, unknown>).summaryBudgetTokens).toBeUndefined();
  });

  it("removes the deprecated alias when resetting agent tool access", async () => {
    writeSettings({ smartCompact: { agentToolEnabled: false } });
    await writeGlobalConfigValue("agentToolAccess", undefined);
    const root = JSON.parse(fs.readFileSync(settings, "utf8"));
    expect(root.smartCompact.agentToolAccess).toBeUndefined();
    expect(root.smartCompact.agentToolEnabled).toBeUndefined();
    expect(loadConfig().agentToolAccess).toBe("inherit");
  });

  it("rejects malformed JSON without replacing it", async () => {
    fs.writeFileSync(settings, "{ definitely-not-json");
    resetConfigCache();
    const before = fs.readFileSync(settings, "utf8");
    await expect(writeGlobalConfigValue("mode", "fast")).rejects.toThrow();
    expect(fs.readFileSync(settings, "utf8")).toBe(before);
  });

  it("leaves the original intact when the settings lock cannot be acquired", async () => {
    writeSettings({ smartCompact: { mode: "balanced" } });
    const before = fs.readFileSync(settings, "utf8");
    fs.mkdirSync(settings + ".lock");
    try {
      await expect(writeGlobalConfigValue("mode", "fast")).rejects.toThrow(
        "Timed out acquiring lock",
      );
      expect(fs.readFileSync(settings, "utf8")).toBe(before);
    } finally {
      fs.rmSync(settings + ".lock", { recursive: true, force: true });
    }
  });

  it("invalidates the load cache after a successful write", async () => {
    writeSettings({ smartCompact: { autoTrigger: true } });
    expect(loadConfig().autoTrigger).toBe(true);
    await writeGlobalConfigValue("autoTrigger", false);
    expect(loadConfig().autoTrigger).toBe(false);
  });

  it("serializes competing process updates without losing either field", async () => {
    writeSettings({ theme: "dark", smartCompact: {} });
    const moduleUrl = pathToFileURL(
      path.resolve(import.meta.dir, "../../shared/src/utils/config.ts"),
    ).href;
    const worker = (setting: string, value: unknown) =>
      Bun.spawn(
        [
          process.execPath,
          "-e",
          `const { writeGlobalConfigValue } = await import(${JSON.stringify(moduleUrl)}); await writeGlobalConfigValue(${JSON.stringify(setting)}, ${JSON.stringify(value)});`,
        ],
        {
          env: { ...process.env, HOME: home },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
    const first = worker("mode", "fast");
    const second = worker("autoTrigger", false);
    const [firstExit, secondExit] = await Promise.all([
      first.exited,
      second.exited,
    ]);
    expect(firstExit).toBe(0);
    expect(secondExit).toBe(0);
    expect(JSON.parse(fs.readFileSync(settings, "utf8"))).toEqual({
      theme: "dark",
      smartCompact: { mode: "fast", autoTrigger: false },
    });
  });
});
