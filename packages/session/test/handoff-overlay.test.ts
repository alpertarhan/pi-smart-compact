import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type ExtensionCommandContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { getKeybindings } from "@earendil-works/pi-tui";
import { ANCHOR_CUSTOM_TYPE } from "../../shared/src/app/navigation-data.ts";
import { resetConfigCache } from "../../shared/src/utils/config.ts";
import { prepareHandoff } from "../src/app/session-handoff.ts";
import { type HandoffPanelSource, showHandoffPanel } from "../src/ui/handoff-overlay.ts";

const ENTER = "\r";
const ESC = "\x1b";
const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

const originalHome = process.env.HOME;
let home = "";
let cwd = "";
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "handoff-overlay-"));
  cwd = path.join(home, "project");
  fs.mkdirSync(cwd, { recursive: true });
  process.env.HOME = home;
  resetConfigCache();
});
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  resetConfigCache();
});

function session(anchored: boolean): SessionManager {
  const sm = SessionManager.inMemory(cwd);
  const userId = sm.appendMessage({ role: "user", content: "Completed work.", timestamp: 1 });
  if (anchored) {
    const summary = "ANCHOR_FACT_913";
    sm.appendCustomMessageEntry(ANCHOR_CUSTOM_TYPE, `Anchor: reviewed\n\n${summary}`, true, { anchor: { name: "reviewed", summary, targetId: userId } });
  }
  return sm;
}

type Ui = { note?: string; notes?: Array<string | undefined>; choice?: string; choices?: Array<string | undefined> };
function harness(source: HandoffPanelSource, ui: Ui = {}) {
  const log = {
    editors: [] as Array<[string, string | undefined]>,
    selects: [] as string[][],
    notices: [] as Array<[string, string | undefined]>,
    notes: [] as Array<string | undefined>,
    opens: 0,
  };
  let screen: { render(width: number): string[]; handleInput(data: string): void } | undefined;
  const ctx = {
    ui: {
      editor: async (title: string, prefill?: string) => { log.editors.push([title, prefill]); return ui.notes ? ui.notes.shift() : ui.note; },
      select: async (title: string, options: string[]) => { log.selects.push([title, ...options]); return ui.choices ? ui.choices.shift() : ui.choice; },
      custom: (factory: (...args: unknown[]) => { render(width: number): string[]; handleInput(data: string): void }) =>
        new Promise<unknown>((resolve) => {
          log.opens++;
          screen = factory({ terminal: { rows: 40, columns: 80 }, requestRender: () => { } }, theme, getKeybindings(), resolve) as typeof screen;
        }),
      notify: (message: string, type?: string) => { log.notices.push([message, type]); },
    },
  } as unknown as ExtensionCommandContext;
  const traced: HandoffPanelSource = "prepare" in source
    ? { prepare: (note) => { log.notes.push(note); return source.prepare(note); } }
    : source;
  const run = showHandoffPanel(ctx, traced);
  return { run, log, screen: () => screen };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("handoff on Pi's dialogs", () => {
  it("reads the whole seed under its size and sources, then offers Go back first; only Open the new session resolves with the handoff", async () => {
    const back = harness({ prepare: async (note) => (await prepareHandoff({ cwd, sessionManager: session(true) }, note))! }, { notes: ["continue parser", undefined], choice: "Go back" });
    await tick();
    const seed = back.screen()!.render(100).join("\n");
    expect(seed).toContain("Seed: ");
    expect(seed).toContain("sources: note, anchor");
    // The viewer indents every line by two columns.
    expect(seed).toContain("  ## Note\n  continue parser");
    back.screen()!.handleInput(ENTER);
    await tick();
    expect(back.log.editors).toEqual([["Add a note for the next session (optional)", undefined], ["Add a note for the next session (optional)", "continue parser"]]);
    expect(back.log.notes).toEqual(["continue parser"]);
    expect(back.log.selects).toEqual([["Open a new session with this handoff?", "Go back", "Open the new session"]]);
    expect(await back.run).toBeUndefined();

    const open = harness({ prepare: async (note) => (await prepareHandoff({ cwd, sessionManager: session(true) }, note))! }, { note: "continue parser", choice: "Open the new session" });
    await tick();
    open.screen()!.handleInput(ESC);
    const prepared = await open.run;
    expect(prepared?.handoff.content).toContain("## Note\ncontinue parser");
    expect(open.log.notices).toEqual([]);
  });

  it("Esc on the note field stops with nothing prepared; an empty note goes on without one", async () => {
    const stopped = harness({ prepare: async () => null }, { note: undefined });
    expect(await stopped.run).toBeUndefined();
    expect(stopped.log.notes).toEqual([]);
    expect(stopped.log.opens).toBe(0);

    const empty = harness({ prepare: async (note) => (await prepareHandoff({ cwd, sessionManager: session(true) }, note))! }, { notes: ["   ", undefined] });
    await tick();
    expect(empty.log.notes).toEqual([undefined]);
    empty.screen()!.handleInput(ESC);
    await empty.run;
  });

  it("Go back or Esc on the choice is one level back: the note editor again, with the note as typed; Enter there prepares again", async () => {
    const title = "Add a note for the next session (optional)";
    for (const choice of ["Go back", undefined]) {
      const h = harness({ prepare: async (note) => (await prepareHandoff({ cwd, sessionManager: session(true) }, note))! },
        { notes: ["continue parser", "continue parser, and the tests", undefined], choices: [choice, choice] });
      await tick();
      h.screen()!.handleInput(ESC);
      await tick();
      h.screen()!.handleInput(ESC);
      await tick();
      expect(h.log.editors).toEqual([[title, undefined], [title, "continue parser"], [title, "continue parser, and the tests"]]);
      expect(h.log.notes).toEqual(["continue parser", "continue parser, and the tests"]);
      expect(h.log.selects.length).toBe(2);
      expect(h.log.opens).toBe(2);
      // Esc in the reopened editor closes everything.
      expect(await h.run).toBeUndefined();
      expect(h.log.notices).toEqual([]);
    }
  });

  it("says when there is nothing to hand off, and asks nothing", async () => {
    const nothing = harness({ prepare: async (note) => prepareHandoff({ cwd, sessionManager: session(false) }, note) }, { note: "  " });
    expect(await nothing.run).toBeUndefined();
    expect(nothing.log.notices).toEqual([["Nothing to hand off yet. Write a note, or mark this point first (/smart-compact context).", "warning"]]);
    expect(nothing.log.opens).toBe(0);
    expect(nothing.log.selects).toEqual([]);
  });

  it("shows a failed prepare as one error line and opens nothing", async () => {
    const failed = harness({ prepare: async () => { throw new Error("session file is unreadable"); } }, { note: "note" });
    expect(await failed.run).toBeUndefined();
    expect(failed.log.notices).toEqual([["Handoff failed: session file is unreadable", "error"]]);
    expect(failed.log.opens).toBe(0);
  });

  it("dry-run shows the seed read-only, with close on Esc, and resolves with nothing", async () => {
    const preview = (await prepareHandoff({ cwd, sessionManager: session(true) }, "note"))!;
    const dry = harness({ preview });
    await tick();
    const screen = dry.screen()!;
    expect(screen.render(100).join("\n")).toContain("Esc close");
    expect(dry.log.editors).toEqual([]);
    screen.handleInput(ESC);
    expect(await dry.run).toBeUndefined();
    expect(dry.log.selects).toEqual([]);
  });

  it("does not emit a terminal escape sequence from the header or the seed", async () => {
    const preview = (await prepareHandoff({ cwd, sessionManager: session(true) }, "note"))!;
    const evil = { ...preview, handoff: { ...preview.handoff, content: "before ESC\x1b[2J\x1b[1;9H AFTER", name: "evil\x1b]0;pwned\x07name" } };
    const shown = harness({ preview: evil });
    await tick();
    const out = shown.screen()!.render(100).join("\n");
    expect(out).toContain("before ESC");
    expect(out).not.toContain("\x1b[2J");
    expect(out).not.toContain("\x1b]0;pwned");
  });
});
