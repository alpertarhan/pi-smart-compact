import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getKeybindings, stripTerminalSequences } from "@earendil-works/pi-tui";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { showAnchorList } from "../../session/src/index.ts";
import { registerSmartCompactCommand } from "../src/app/register-smart-compact-command.ts";
import { parseSmartCompactCommand } from "../src/app/smart-compact-input.ts";
import { resetConfigCache } from "../../shared/src/utils/config.ts";
import { fakeModel } from "./fixtures.ts";

const modelToken = (token: string) => token === "openai/gpt-5";

describe("the first word of /smart-compact is strict", () => {
  it.each(["help", "-h", "--help", "?"])("answers %j with the usage and no run", (args) => {
    const result = parseSmartCompactCommand(args, modelToken);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.level).toBe("info");
      expect(result.error).toContain("run");
    }
  });

  it.each([
    ["metrix", "metrics"],
    ["stting", "settings"],
    ["restor", "restore"],
    ["handom", "handoff"],
  ])("answers the typo %j with the nearest verb %j and no run", (args, verb) => {
    const result = parseSmartCompactCommand(args, modelToken);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.level).toBe("warning");
      expect(result.error).toContain(verb);
    }
  });

  it("names the nearest verb only when one is close", () => {
    const typo = parseSmartCompactCommand("metrix", modelToken);
    expect(typo.ok).toBe(false);
    if (!typo.ok) expect(typo.error).toContain('Unknown: "metrix". Nearest: metrics.');
    const far = parseSmartCompactCommand("xyzzyq", modelToken);
    expect(far.ok).toBe(false);
    if (!far.ok) {
      expect(far.error).toContain('Unknown: "xyzzyq".');
      expect(far.error).not.toContain("Nearest");
    }
  });

  it.each(["run", "status", "undo", "metrics", "dashboard", "restore", "loops", "settings", "storage", "trim", "handoff", "context"])(
    "never calls the known verb %j unknown, alone or with extra words",
    (verb) => {
      for (const args of [verb, verb + " verbose"]) {
        const result = parseSmartCompactCommand(args, modelToken);
        // A verb is either understood or answered in other words, never "Unknown".
        expect(result.ok || !result.error.includes("Unknown:")).toBe(true);
      }
    },
  );

  it.each(["progress", "cancel", "fix the parser", "constructor toString"])(
    "does not turn %j into a compaction request",
    (args) => {
      const result = parseSmartCompactCommand(args, modelToken);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.level).toBe("warning");
    },
  );

  it("takes run as the verb for a compaction, with a mode, a model, flags and a note", () => {
    const bare = parseSmartCompactCommand("run", modelToken);
    expect(bare.ok && bare.value.action).toBeUndefined();
    const balanced = parseSmartCompactCommand("run balanced", modelToken);
    expect(balanced.ok && balanced.value.mode).toBe("balanced");
    const full = parseSmartCompactCommand(
      "run openai/gpt-5 --max-calls=4 --focus=auth -- fast startup in src/auth.ts",
      modelToken,
    );
    expect(full).toEqual({
      ok: true,
      value: {
        modelArg: "openai/gpt-5",
        mode: undefined,
        verbose: false,
        dryRun: false,
        action: undefined,
        focus: "auth",
        note: "fast startup in src/auth.ts",
        maxLlmCalls: 4,
        maxLlmInputTokens: undefined,
        timeoutMs: undefined,
      },
    });
    const noted = parseSmartCompactCommand('run balanced --note="keep the terminology"', modelToken);
    expect(noted.ok && noted.value.note).toBe("keep the terminology");
  });

  it("keeps every compaction input the parser took before run was a word", () => {
    const balanced = parseSmartCompactCommand("balanced", modelToken);
    expect(balanced.ok && balanced.value.mode).toBe("balanced");
    const verbose = parseSmartCompactCommand("openai/gpt-5 verbose dry-run", modelToken);
    expect(verbose.ok && [verbose.value.modelArg, verbose.value.verbose, verbose.value.dryRun]).toEqual(["openai/gpt-5", true, true]);
    const light = parseSmartCompactCommand("light", modelToken);
    expect(light.ok && light.value.mode).toBe("thorough");
    const note = parseSmartCompactCommand("-- fast is part of this note, not a mode", modelToken);
    expect(note.ok && note.value.note).toBe("fast is part of this note, not a mode");
  });

  it.each(["balanced fix the parser", "run balanced fix the parser", "openai/gpt-5 and careful"])(
    "refuses the free word after %j instead of making it the note",
    (args) => {
      const result = parseSmartCompactCommand(args, modelToken);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.level).toBeUndefined();
        expect(result.error).toContain("--note=");
      }
    },
  );

  it("keeps dry-run and the note for handoff, and today's extra words for the other verbs", () => {
    const handoff = parseSmartCompactCommand("handoff dry-run -- ship it", modelToken);
    expect(handoff.ok && [handoff.value.action, handoff.value.dryRun, handoff.value.note]).toEqual(["handoff", true, "ship it"]);
    const restore = parseSmartCompactCommand("restore path/to/backup", modelToken);
    expect(restore.ok && restore.value.action).toBe("restore");
  });
});

describe("/smart-compact at the command", () => {
  const originalHome = process.env.HOME;
  let home = "";
  beforeAll(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "psc-grammar-"));
    process.env.HOME = home;
  });
  afterAll(() => {
    process.env.HOME = originalHome;
    fs.rmSync(home, { recursive: true, force: true });
  });
  beforeEach(() => resetConfigCache());

  const MODEL = fakeModel("model", 100_000);
  initTheme();
  const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

  function command(extra: Record<string, unknown> = {}) {
    let registered: { handler(args: string, ctx: unknown): Promise<void> } | undefined;
    const runs: unknown[] = [];
    const notices: [string, string][] = [];
    registerSmartCompactCommand(
      { registerCommand: (_name: string, options: typeof registered) => { registered = options; } } as never,
      {
        runManualCompaction: (async (input: unknown) => { runs.push(input); }) as never,
        ...extra,
      } as never,
    );
    const shown: string[] = [];
    const ctx = {
      hasUI: true,
      mode: "tui",
      model: MODEL,
      waitForIdle: async () => {},
      modelRegistry: { getAvailable: () => [MODEL], find: () => MODEL },
      ui: {
        notify: (message: unknown, type: string) => notices.push([type, String(message)]),
        // The screen is drawn once, then Esc closes it.
        custom: (factory: (...args: unknown[]) => { render(width: number): string[]; handleInput(data: string): void }) =>
          new Promise<unknown>((resolve) => {
            const screen = factory({ terminal: { rows: 24, columns: 80 }, requestRender: () => {} }, theme, getKeybindings(), resolve);
            shown.push(stripTerminalSequences(screen.render(80).join("\n")));
            screen.handleInput("\x1b");
          }),
      },
    };
    return {
      run: (args: string) => registered!.handler(args, ctx),
      runs,
      notices,
      shown,
    };
  }

  it("opens the anchors list from context in the TUI", async () => {
    const empty = { anchors: [], total: 0, nextOffset: null };
    const { run, shown } = command({
      extensions: { session: {
        openAnchors: (ctx: Parameters<typeof showAnchorList>[0]) => showAnchorList(ctx, {
          availability: () => ({ enabled: true, recall: true, pivot: true }),
          list: () => empty,
          recall: async () => empty,
          create: async () => ({ ok: true, message: "Anchor saved." }),
          pivot: async () => ({ ok: true, message: "Returned." }),
        }),
      } },
    });
    await run("context");
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain("Smart compact anchors");
  });

  it("help prints the usage and starts no compaction", async () => {
    const { run, runs, notices } = command();
    await run("help");
    expect(runs).toHaveLength(0);
    expect(notices.map(([, message]) => message).join("\n")).toContain("run");
  });

  it("a typo names the nearest verb and starts no compaction", async () => {
    const { run, runs, notices } = command();
    await run("metrix");
    expect(runs).toHaveLength(0);
    expect(notices.map(([, message]) => message).join("\n")).toContain("metrics");
  });

  it("a known verb with extra words is never called unknown: context verbose goes to the context screen", async () => {
    const { run, runs, notices } = command();
    await run("context verbose");
    expect(runs).toHaveLength(0);
    const text = notices.map(([, message]) => message).join("\n");
    expect(text).not.toContain("Unknown:");
    // This harness attaches no navigation, so the context screen answers in its own words.
    expect(text).toContain("Context navigation");
    expect(text).toContain("pi-smart-session");
    expect(text).not.toContain("internal");
  });

  it("run starts one compaction, with no note taken from the verb", async () => {
    const { run, runs } = command();
    await run("run");
    expect(runs).toHaveLength(1);
    expect((runs[0] as { userNote?: string; force: boolean }).userNote).toBeUndefined();
    expect((runs[0] as { force: boolean }).force).toBe(true);
  });
});
