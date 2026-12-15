import { beforeAll, describe, expect, it } from "bun:test";
import fs from "node:fs";
import { settingsFile } from "../../shared/src/infra/paths.ts";
import { type ExtensionCommandContext, initTheme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { fakeCustom, useTempHome } from "./fixtures.ts";
import type { SmartCompactPolicy } from "../src/app/smart-compact-policy.ts";
import { HOME_VERBS, homeVerbs, showHome } from "../src/ui/home.ts";
import { formatExtensions, showExtensions } from "../src/ui/extensions.ts";
import { writeGlobalConfigValue } from "../../shared/src/utils/config.ts";

const ENTER = "\r";
const ESC = "\x1b";
const DOWN = "\x1b[B";

beforeAll(() => initTheme("dark", false));
useTempHome("extensions-ui-");

type Ready = { backend: "hindsight" | "mnemopi"; ready: boolean; reason: string };
const memory = (result: Ready | Error = { backend: "mnemopi", ready: true, reason: "ok" }) => {
  const calls: unknown[] = [];
  return { calls, memory: { readiness: async (config: unknown) => { calls.push(config); if (result instanceof Error) throw result; return result; } } };
};
const ext = (value: object) => value as never;
const plain = (component: { render(width: number): readonly string[] }, width = 100) =>
  stripTerminalSequences(component.render(width).join("\n"));

describe("home verbs", () => {
  it("keeps the full constant and adds extensions", () => {
    expect(HOME_VERBS).toContain("extensions");
    expect(homeVerbs(ext({ session: {} }))).toEqual([...HOME_VERBS]);
  });
  it("drops context and handoff without Session", () => {
    const verbs = homeVerbs(ext({ memory: {} }));
    expect(verbs).not.toContain("context");
    expect(verbs).not.toContain("handoff");
    expect(verbs).toContain("extensions");
    expect(verbs).toContain("run");
  });
  it("shows only the rows that can work", () => {
    const policy = { snapshot: () => ({ autoTrigger: true }) } as unknown as SmartCompactPolicy;
    const fake = fakeCustom();
    const screen = { getContextUsage: () => undefined, ui: { custom: fake.custom } } as unknown as ExtensionCommandContext;
    void showHome(screen, policy, "status", ext({}));
    const shown = plain(fake.component!);
    expect(shown).toContain("Extensions");
    expect(shown).not.toContain("Anchors");
    expect(shown).not.toContain("Handoff");
  });
});

describe("formatExtensions", () => {
  it("explains a missing package without probing and without an install claim", async () => {
    const text = await formatExtensions(ext({}));
    for (const name of ["session", "memory"]) expect(text).toContain("pi install npm:pi-smart-" + name);
    expect(text).toContain("/reload");
    expect(text).toMatch(/already installed/i);
    expect(text).toMatch(/Smart Compact 11/);
  });
  it("names the invalid selection without probing the default store", async () => {
    fs.writeFileSync(settingsFile(), JSON.stringify({ smartCompact: { memoryBackend: "hindsigt" } }));
    const ready = memory();
    const text = await formatExtensions(ext(ready));
    expect(text).toContain("needs setup");
    expect(text).toContain("smartCompact.memoryBackend");
    expect(ready.calls).toHaveLength(0);
  });
  it("reports configuration readiness, never a live check", async () => {
    const ready = memory();
    const text = await formatExtensions(ext({ session: {}, memory: ready.memory }));
    expect(ready.calls).toHaveLength(1);
    expect(text).toMatch(/not tested|config/i);
    expect(text).not.toMatch(/verified|connected/i);
    expect(text).not.toContain("pi install npm:pi-smart-memory");
  });
  it("shows the reason when setup is missing or the check fails", async () => {
    const need = memory({ backend: "hindsight", ready: false, reason: "Hindsight base URL missing" });
    expect(await formatExtensions(ext({ memory: need.memory }))).toContain("Hindsight base URL missing");
    const broken = memory(new Error("boom"));
    expect(await formatExtensions(ext({ memory: broken.memory }))).toContain("boom");
  });
  it("separates disabled agent access from loaded extensions", async () => {
    await writeGlobalConfigValue("toolLoading", "off");
    const text = await formatExtensions(ext({ session: {}, memory: memory().memory }));
    expect(text).toContain("Agent tools: off");
    expect(text).toContain("Session · loaded");
    expect(text).toContain("Memory · ready");
    expect(text).not.toContain("Enter opens");
  });

  it("distinguishes saved settings from a loaded package without a backend check", async () => {
    await writeGlobalConfigValue("memoryBackend", "hindsight");
    await writeGlobalConfigValue("contextPivotEnabled", true);
    const text = await formatExtensions(ext({}));
    expect(text).toContain("Saved Memory settings");
    expect(text).toContain("Saved Session settings");
    expect(text).not.toContain("needs setup");
    expect(text).toContain("pi install npm:pi-smart-memory");
  });

  it("says when Session navigation is switched off in settings", async () => {
    await writeGlobalConfigValue("contextNavigationEnabled", false);
    expect(await formatExtensions(ext({ session: {} }))).toMatch(/off in settings/i);
  });
});

function harness(extensions: object) {
  const screens: { render(width: number): readonly string[]; handleInput?(data: string): void }[] = [];
  const opened: string[] = [];
  const ctx = {
    ui: {
      custom: (factory: (...args: unknown[]) => never) => new Promise((resolve) => {
        screens.push(factory({ requestRender: () => { }, terminal: { rows: 24, columns: 80 } }, { fg: (_c: string, t: string) => t, bold: (t: string) => t }, undefined, resolve));
      }),
    },
  } as unknown as ExtensionCommandContext;
  const done = showExtensions(ctx, ext(extensions), async (category) => { opened.push(category); }, "back");
  const tick = () => Bun.sleep(0);
  return { screens, opened, done, tick, top: () => screens[screens.length - 1]! };
}

describe("showExtensions", () => {
  it("opens the Context and Memory categories for loaded packages and returns to the page", async () => {
    const ready = memory();
    const h = harness({ session: {}, memory: ready.memory });
    await h.tick();
    expect(plain(h.top())).toContain("Esc back");
    h.top().handleInput?.(ENTER);
    await h.tick();
    h.top().handleInput?.(DOWN);
    h.top().handleInput?.(ENTER);
    await h.tick();
    expect(h.opened).toEqual(["context", "memory"]);
    h.top().handleInput?.(ESC);
    await h.done;
  });
  it("explains a missing package in a panel and Esc returns to the list", async () => {
    const h = harness({});
    await h.tick();
    h.top().handleInput?.(ENTER);
    const shown = plain(h.top());
    expect(shown).toContain("pi install npm:pi-smart-session");
    expect(shown).toContain("/reload");
    h.top().handleInput?.(ESC);
    expect(plain(h.top())).toContain("Memory");
    expect(h.opened).toEqual([]);
    h.top().handleInput?.(ESC);
    await h.done;
  });
  it("shows the readiness reason and fits narrow terminals", async () => {
    const h = harness({ memory: memory({ backend: "hindsight", ready: false, reason: "Hindsight base URL missing" }).memory });
    await h.tick();
    h.top().handleInput?.(DOWN);
    expect(plain(h.top())).toContain("Hindsight base URL missing");
    for (const line of h.top().render(40)) expect(visibleWidth(line)).toBeLessThanOrEqual(40);
    h.top().handleInput?.(ESC);
    await h.done;
  });
});
