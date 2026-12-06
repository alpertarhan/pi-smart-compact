import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readContextGuide } from "../packages/shared/src/app/context-guide.ts";
import { resetConfigCache } from "../packages/shared/src/utils/config.ts";

const originalHome = process.env.HOME;
let home = "";

function writeSettings(smartCompact: Record<string, unknown>) {
  fs.writeFileSync(path.join(home, ".pi", "agent", "settings.json"), JSON.stringify({ smartCompact }));
  resetConfigCache();
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "psc-guide-"));
  process.env.HOME = home;
  fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
  resetConfigCache();
});

afterEach(() => {
  process.env.HOME = originalHome;
  fs.rmSync(home, { recursive: true, force: true });
  resetConfigCache();
});

describe("readContextGuide", () => {
  it("is always available while session navigation is on, even with a stale removed key", async () => {
    writeSettings({ contextGuidanceEnabled: false });
    expect((await readContextGuide()).length).toBeGreaterThan(0);
  });

  it("is refused when session navigation is off", async () => {
    writeSettings({ contextNavigationEnabled: false });
    await expect(readContextGuide()).rejects.toThrow("disabled");
  });
});
