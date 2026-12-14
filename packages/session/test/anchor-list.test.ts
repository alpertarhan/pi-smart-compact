import { beforeAll, describe, expect, it } from "bun:test";
import { type ExtensionCommandContext, initTheme } from "@earendil-works/pi-coding-agent";
import { type Component, getKeybindings, stripTerminalSequences, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import type { AnchorQuery, AnchorRecallHit, AnchorRecallQuery, AnchorRecord, NavigationPanelActions } from "../../shared/src/app/navigation-types.ts";
import { clip, showAnchorList } from "../src/ui/anchor-list.ts";

const ENTER = "\r";
const ESC = "\x1b";
const DOWN = "\x1b[B";

beforeAll(() => initTheme("dark", false));

function anchor(index: number, extra: Partial<AnchorRecord> = {}, summary = "summary " + index): AnchorRecord {
  return {
    id: "entry-" + index,
    data: { name: "anchor-" + index, targetId: "target-" + index, summary },
    onBranch: true,
    timestamp: "2026-09-27T10:00:00.000Z",
    ...extra,
  };
}

interface Options {
  anchors?: AnchorRecord[];
  count?: number;
  rows?: number;
  availability?: { enabled?: boolean; recall?: boolean; pivot?: boolean; mutationBlocked?: string };
  editor?: (title: string, prefill?: string) => string | undefined;
  input?: () => string | undefined;
  hits?: AnchorRecallHit[];
  hangRecall?: boolean;
  answer?: (title: string, choices: string[]) => string | undefined | Promise<string | undefined>;
  createResults?: Array<{ ok: boolean; message: string }>;
}

// The list shows local time, as the undo list does.
const localClock = (timestamp: string) => new Date(timestamp).toLocaleString(undefined, { month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" });

function hit(index: number): AnchorRecallHit {
  return { ...anchor(index, {}, "found " + index), id: "hit-" + index, sessionId: "abcdef123456", sessionFile: "/s/" + index, cwd: "/home/u/code/proj-" + index };
}

function harness(options: Options = {}) {
  const anchors = options.anchors ?? Array.from({ length: options.count ?? 3 }, (_, index) => anchor(index));
  const log = {
    list: [] as AnchorQuery[],
    recall: [] as AnchorRecallQuery[],
    inputs: 0,
    create: [] as string[][],
    pivot: [] as Array<[string, string]>,
    notices: [] as Array<[string, string | undefined]>,
    editors: [] as Array<[string, string | undefined]>,
    selects: [] as string[][],
    selectSignals: [] as Array<AbortSignal | undefined>,
    opened: 0,
    customOpen: false,
    openAtCall: [] as Array<[string, boolean]>,
  };
  const actions: NavigationPanelActions = {
    availability: () => ({ enabled: true, recall: true, pivot: true, ...options.availability }),
    list: (query = {}) => {
      log.list.push(query);
      const offset = query.offset ?? 0;
      const limit = Math.min(query.limit ?? 30, 100);
      const page = anchors.slice(offset, offset + limit);
      return { anchors: page, total: anchors.length, nextOffset: offset + limit < anchors.length ? offset + limit : null };
    },
    recall: async (query = {}) => {
      log.recall.push(query);
      if (options.hangRecall) await new Promise<never>((_resolve, reject) => query.signal?.addEventListener("abort", () => reject(new Error("The operation was aborted"))));
      const hits = options.hits ?? [];
      const offset = query.offset ?? 0;
      const limit = Math.min(query.limit ?? 30, 100);
      return { anchors: hits.slice(offset, offset + limit), total: hits.length, nextOffset: offset + limit < hits.length ? offset + limit : null };
    },
    create: async (name, summary) => {
      log.openAtCall.push(["create", log.customOpen]);
      log.create.push([name, summary]);
      return options.createResults?.shift() ?? { ok: true, message: "Anchor saved." };
    },
    pivot: async (target, carryover) => {
      log.openAtCall.push(["pivot", log.customOpen]);
      log.pivot.push([target, carryover]);
      return { ok: true, message: "Returned." };
    },
  };
  let component: (Component & { capturesViewportInput?: boolean }) | undefined;
  const ctx = {
    ui: {
      custom: (factory: (tui: TUI, theme: unknown, kb: unknown, done: (result: unknown) => void) => Component) =>
        new Promise((resolve) => {
          log.opened++;
          log.customOpen = true;
          const tui = { terminal: { rows: options.rows ?? 40, columns: 80 }, requestRender: () => { } } as unknown as TUI;
          component = factory(tui, { fg: (_c: string, t: string) => t, bold: (t: string) => t }, getKeybindings(), (result) => {
            log.customOpen = false;
            resolve(result);
          });
        }),
      editor: async (title: string, prefill?: string) => {
        log.openAtCall.push(["editor", log.customOpen]);
        log.editors.push([title, prefill]);
        return options.editor?.(title, prefill);
      },
      input: async () => {
        log.inputs++;
        log.openAtCall.push(["input", log.customOpen]);
        return options.input?.();
      },
      select: async (title: string, choices: string[], opts?: { signal?: AbortSignal }) => {
        log.openAtCall.push(["select", log.customOpen]);
        log.selects.push([title, ...choices]);
        log.selectSignals.push(opts?.signal);
        if (!title.startsWith("Searching")) return options.answer?.(title, choices);
        // Like Pi, a waiting dialog nobody answers stays open until it is aborted.
        return options.answer?.(title, choices) ?? new Promise<undefined>(() => { });
      },
      notify: (message: string, type?: string) => { log.notices.push([message, type]); },
    },
  } as unknown as ExtensionCommandContext;
  const run = showAnchorList(ctx, actions);
  const shown = (width = 80) => {
    if (!component) throw new Error("the list did not open");
    return stripTerminalSequences(component.render(width).join("\n"));
  };
  const press = (...keys: string[]) => {
    if (!component?.handleInput) throw new Error("the list did not open");
    for (const key of keys) component.handleInput(key);
  };
  return { run, log, shown, press, component: () => component };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("anchors list", () => {
  it("lists anchors in the order list() gives, with the title, key line and branch value", () => {
    const h = harness({
      anchors: [anchor(0), anchor(1, { onBranch: false, timestamp: "2026-09-26T08:30:00.000Z" }), anchor(2)],
    });
    const out = h.shown();
    expect(out).toContain("Smart compact anchors · 3");
    expect(out).toContain("↑↓ move · Enter return · v view · n mark · s search this project · Esc close");
    expect(out.indexOf("anchor-0")).toBeLessThan(out.indexOf("anchor-1"));
    expect(out.indexOf("anchor-1")).toBeLessThan(out.indexOf("anchor-2"));
    expect(out).toContain(localClock("2026-09-27T10:00:00.000Z"));
    expect(out).toContain(localClock("2026-09-26T08:30:00.000Z") + " · other branch");
  });

  it("keeps actions usable in a narrow pane and hides return and view with no anchors", () => {
    const empty = harness({ count: 0, rows: 16 });
    const out = empty.shown(60);
    expect(out).not.toContain("Enter return");
    expect(out).not.toContain("v view");
    expect(out).toContain("n mark");
    const h = harness({ count: 40, rows: 16 });
    const lines = h.shown(60).split("\n");
    expect(lines.every(line => visibleWidth(line) <= 60)).toBe(true);
    expect(lines.at(-1)).toContain("Esc close");
    expect(lines.length).toBeLessThanOrEqual(13);
  });

  it("fetches every page through nextOffset", () => {
    const h = harness({ count: 230 });
    expect(h.log.list.map((query) => query.offset ?? 0)).toEqual([0, 100, 200]);
    expect(h.shown()).toContain("Smart compact anchors · 230");
  });

  it("shows 20 rows on a tall terminal and 6 on a short one", () => {
    const rows = (terminalRows: number) =>
      harness({ count: 40, rows: terminalRows }).shown().split("\n").filter((line) => /anchor-\d+ /.test(line)).length;
    expect(rows(40)).toBe(20);
    expect(rows(10)).toBe(6);
  });

  it("claims the viewport keys so Pi does not scroll the transcript", () => {
    expect(harness().component()?.capturesViewportInput).toBe(true);
  });

  it("opens no list when navigation is off", async () => {
    const h = harness({ availability: { enabled: false } });
    await h.run;
    expect(h.log.opened).toBe(0);
    expect(h.log.notices.map(([message]) => message).join(" ")).toContain("Session navigation is off");
    expect(h.log.notices[0]?.[0]).toContain("smartCompact.contextNavigationEnabled");
  });

  it("never says rewind", () => {
    const h = harness({ availability: { mutationBlocked: "Agent is running." } });
    expect(h.shown().toLowerCase()).not.toContain("rewind");
    h.press(DOWN, "v");
    expect(h.shown().toLowerCase()).not.toContain("rewind");
  });

  it("closes on Esc without any mutation", async () => {
    const h = harness();
    h.press(DOWN, ESC);
    await h.run;
    expect(h.log.pivot).toEqual([]);
    expect(h.log.create).toEqual([]);
    expect(h.log.editors).toEqual([]);
    expect(h.log.selects).toEqual([]);
  });

  it("returns after the list closed, needs a carryover, and offers Go back first", async () => {
    const h = harness({ editor: () => "keep the parser fix", answer: (_title, choices) => choices[1] });
    h.press(DOWN, ENTER);
    await h.run;
    expect(h.log.pivot).toEqual([["entry-1", "keep the parser fix"]]);
    expect(h.log.editors[0]?.[0]).toBe("Carry over to anchor-1: facts, decisions, next steps");
    const [title, ...choices] = h.log.selects[0]!;
    expect(choices).toEqual(["Go back", "Return to this anchor"]);
    expect(title.startsWith("Return to anchor-1?\n")).toBe(true);
    expect(title).toContain("keep the parser fix");
    expect(title).toContain("nothing is rolled back");
    expect(h.log.openAtCall).toEqual([["editor", false], ["select", false], ["pivot", false]]);
    expect(h.log.notices.at(-1)).toEqual(["Returned.", "info"]);
  });

  it("keeps the carryover editor open while the text is empty; only Esc leaves it", async () => {
    const texts = ["  ", "", "carry"];
    const h = harness({ editor: () => texts.shift(), answer: (_title, choices) => choices[1] });
    h.press(ENTER);
    await h.run;
    expect(h.log.editors.map(([, prefill]) => prefill)).toEqual([undefined, "  ", ""]);
    expect(h.log.pivot).toEqual([["entry-0", "carry"]]);

    const left = harness({ editor: () => undefined });
    left.press(ENTER);
    await tick();
    expect(left.log.editors).toEqual([["Carry over to anchor-0: facts, decisions, next steps", undefined]]);
    expect(left.log.selects).toEqual([]);
    expect(left.log.customOpen).toBe(true);
    left.press(ESC);
    await left.run;
  });

  it("does not return on Go back, on the first choice by default, or on Esc", async () => {
    const answers = [() => "Go back", (_title: string, choices: string[]) => choices[0], () => undefined];
    for (const answer of answers) {
      const h = harness({ editor: () => "carry", answer });
      h.press(ENTER);
      await tick();
      expect(h.log.selects.map(([, ...choices]) => choices)).toEqual([["Go back", "Return to this anchor"]]);
      expect(h.log.pivot).toEqual([]);
      expect(h.log.opened).toBe(2);
      h.press(ESC);
      await h.run;
    }
  });

  it("Go back or Esc on the way to a return is one level back: the list again, on the same anchor", async () => {
    const cases = [
      { name: "Esc on the carryover editor", editor: () => undefined, expectChoice: false },
      { name: "Esc on the choice", editor: () => "carry", answer: () => undefined, expectChoice: true },
      { name: "Go back", editor: () => "carry", answer: () => "Go back", expectChoice: true },
    ];
    for (const test of cases) {
      const h = harness({ editor: test.editor, answer: "answer" in test ? test.answer : undefined });
      h.press(DOWN, ENTER);
      await tick();
      expect(h.log.selects.length).toBe(test.expectChoice ? 1 : 0);
      expect(h.log.pivot).toEqual([]);
      expect(h.log.notices).toEqual([]);
      // The list is open again, on anchor-1; Esc there closes it.
      expect(h.log.opened).toBe(2);
      expect(h.log.customOpen).toBe(true);
      expect(h.shown()).toMatch(/→ anchor-1\b/);
      h.press(ESC);
      await h.run;
      expect(h.log.customOpen).toBe(false);
    }
  });

  it("answers Enter with a notice and no editor when return is off or blocked", () => {
    for (const availability of [{ pivot: false }, { mutationBlocked: "Agent is running." }]) {
      const h = harness({ availability });
      h.press(ENTER);
      expect(h.log.notices.length).toBe(1);
      expect(h.log.editors).toEqual([]);
      expect(h.log.customOpen).toBe(true);
    }
    const blocked = harness({ availability: { mutationBlocked: "Agent is running." } });
    expect(blocked.shown()).toContain("Agent is running.");
  });

  it("opens the full summary with v and comes back to the same row on Esc", async () => {
    const long = "start " + "word ".repeat(200) + "THE-END";
    const h = harness({ anchors: [anchor(0), anchor(1, {}, long), anchor(2)] });
    h.press(DOWN, "v");
    const viewer = h.shown();
    expect(viewer).not.toContain("Smart compact anchors");
    expect(viewer).toContain("anchor-1");
    expect(viewer).toContain("start word word");
    h.press(ESC);
    expect(h.log.customOpen).toBe(true);
    expect(h.shown()).toContain("Smart compact anchors · 3");
    h.press(ENTER); // still on anchor-1 after the viewer closed
    await tick();
    expect(h.log.editors[0]?.[0]).toContain("anchor-1");
    await tick();
    expect(h.shown()).toMatch(/→ anchor-1\b/); // Esc on the editor came back to the same row
    h.press(ESC);
    await h.run;
  });

  it("marks this point: an empty name does nothing", async () => {
    const h = harness({ input: () => "  " });
    h.press("n");
    await tick();
    // Esc on the prompt is one step back: the list is open again.
    expect(h.log.opened).toBe(2);
    h.press("\x1b");
    await h.run;
    expect(h.log.editors).toEqual([]);
    expect(h.log.create).toEqual([]);
  });

  it("n from a search marks the point and comes back to this session's anchors, where the new one shows", async () => {
    const h = harness({ hits: [hit(0)], input: () => "parser", editor: () => "summary" });
    h.press("s");
    await tick();
    expect(h.shown()).toContain("this project · 1");
    h.press("n");
    await tick();
    expect(h.log.create).toEqual([["parser", "summary"]]);
    const out = h.shown();
    expect(out).toContain("Smart compact anchors · 3");
    expect(out).not.toContain("parser");
  });

  it("marks this point and shows a failed save, then reopens the editor with the text", async () => {
    const texts = ["parser works", "parser works (edited)"];
    const h = harness({
      input: () => "before-refactor",
      editor: () => texts.shift(),
      createResults: [{ ok: false, message: "Session is busy." }, { ok: true, message: "Anchor saved." }],
    });
    h.press("n");
    await tick();
    expect(h.log.opened).toBe(2);
    h.press("\x1b");
    await h.run;
    expect(h.log.create).toEqual([["before-refactor", "parser works"], ["before-refactor", "parser works (edited)"]]);
    expect(h.log.editors.map(([, prefill]) => prefill)).toEqual([undefined, "parser works"]);
    expect(h.log.notices).toEqual([["Session is busy.", "error"], ["Anchor saved.", "info"]]);
    expect(h.log.openAtCall.every(([, open]) => !open)).toBe(true);
  });

  it("s asks for words and searches this project first, widens to all projects with the same words, then returns", async () => {
    const h = harness({ hits: [hit(2), hit(0), hit(1)], input: () => " parser " });
    h.press("s");
    await tick();
    expect(h.log.opened).toBe(2);
    let out = h.shown();
    expect(out).toContain("Smart compact anchors · this project · 3 · “parser”");
    expect(out).toContain(localClock("2026-09-27T10:00:00.000Z") + " · proj-2");
    expect(out.indexOf("anchor-2")).toBeLessThan(out.indexOf("anchor-0"));
    expect(out).toContain("s all projects");
    expect(h.log.recall[0]).toMatchObject({ scope: "cwd", keyword: "parser" });

    h.press("s");
    await tick();
    out = h.shown();
    expect(out).toContain("Smart compact anchors · all projects · 3 · “parser”");
    expect(out).toContain("s back to this session");
    expect(h.log.recall[1]).toMatchObject({ scope: "all", keyword: "parser" });
    expect(h.log.inputs).toBe(1);

    h.press("s");
    await tick();
    expect(h.log.opened).toBe(4);
    expect(h.log.recall.length).toBe(2);
    expect(h.shown()).toContain("Smart compact anchors · 3");
    expect(h.shown()).not.toContain("parser");
  });

  it("waits in one of Pi's dialogs and closes it when the scan is done", async () => {
    const h = harness({ hits: [hit(0)], input: () => "parser" });
    h.press("s");
    await tick();
    expect(h.log.selects.at(-1)).toEqual(["Searching this project for “parser”…", "Cancel"]);
    expect(h.log.selectSignals.at(-1)?.aborted).toBe(true);
    expect(h.shown()).toContain("this project · 1");
    expect(h.log.notices).toEqual([]);
  });

  it("Esc or Cancel in the waiting dialog stops the scan", async () => {
    for (const answer of [() => Promise.resolve(undefined), () => Promise.resolve("Cancel")]) {
      const h = harness({ hits: [hit(0)], input: () => "parser", hangRecall: true, answer });
      h.press("s");
      await tick();
      expect(h.log.recall[0]?.signal?.aborted).toBe(true);
      expect(h.log.notices).toEqual([["Search cancelled.", "info"]]);
      expect(h.shown()).toContain("Smart compact anchors · 3");
      expect(h.shown()).not.toContain("parser");
    }
  });

  it("keeps the key line within eighty columns in all three modes", async () => {
    const h = harness({ hits: [hit(0)], input: () => "parser" });
    const keyLine = (width: number) => h.shown(width).split("\n").find((line) => line.includes("Esc close"))!;
    expect(keyLine(160).length).toBeLessThanOrEqual(80);
    h.press("s");
    await tick();
    expect(keyLine(160).length).toBeLessThanOrEqual(80);
    h.press("s");
    await tick();
    expect(keyLine(160).length).toBeLessThanOrEqual(80);
  });

  it("sends no keyword for empty words", async () => {
    const h = harness({ hits: [hit(0)], input: () => "  " });
    h.press("s");
    await tick();
    expect(h.log.recall.length).toBe(1);
    expect("keyword" in h.log.recall[0]!).toBe(false);
    expect(h.shown()).toContain("Smart compact anchors · this project · 1");
    expect(h.shown()).not.toContain("“");
  });

  it("a search with no hits says so, where the session list says there are no anchors yet", async () => {
    const h = harness({ anchors: [], hits: [], input: () => "parser" });
    expect(h.shown()).toContain("No anchors yet");
    h.press("s");
    await tick();
    const out = h.shown();
    expect(out).toContain("No matching anchors");
    expect(out).not.toContain("No anchors yet");
    expect(out).toContain("s searches all projects");
  });

  it("follows nextOffset and stops at 200 hits", async () => {
    const h = harness({ hits: Array.from({ length: 350 }, (_, i) => hit(i)), input: () => "" });
    h.press("s");
    await tick();
    expect(h.log.recall.map((query) => query.offset ?? 0)).toEqual([0, 100]);
    expect(h.shown()).toContain("this project · 200");
  });

  it("opens the viewer for a hit and never returns to it", async () => {
    for (const key of [ENTER, "v"]) {
      const h = harness({ hits: [hit(0)], input: () => "" });
      h.press("s");
      await tick();
      h.press(key);
      const viewer = h.shown();
      expect(viewer).toContain("anchor-0");
      expect(viewer).toContain("proj-0");
      expect(viewer).toContain("abcdef12");
      expect(viewer).not.toContain("abcdef123");
      expect(viewer).toContain("found 0");
      expect(h.log.editors).toEqual([]);
      expect(h.log.pivot).toEqual([]);
      expect(h.log.customOpen).toBe(true);
    }
  });

  it("answers s with a notice and no prompt when recall is off", () => {
    const h = harness({ availability: { recall: false } });
    h.press("s");
    expect(h.log.inputs).toBe(0);
    expect(h.log.notices.length).toBe(1);
    expect(h.log.customOpen).toBe(true);
  });

  it("does not emit terminal escape sequences from a name or summary", () => {
    const h = harness({ anchors: [anchor(0, { data: { name: "evil\x1b]0;pwned\x07name", targetId: "t", summary: "before ESC\x1b[2J\x1b[1;9H AFTER" } })] });
    const raw = h.component()!.render(100).join("\n");
    expect(raw).not.toContain("\x1b]0;pwned");
    expect(raw).not.toContain("\x1b[2J");
    h.press("v");
    expect(h.component()!.render(100).join("\n")).not.toContain("\x1b[2J");
  });
});

describe("clip", () => {
  it("cuts by display width: wide characters count two columns", () => {
    const clipped = clip("漢字漢字漢字漢", 7);
    expect(visibleWidth(clipped)).toBe(7);
    expect(stripTerminalSequences(clipped)).toBe("漢字漢…");
  });

  it("returns text under the budget unchanged", () => {
    expect(clip("short", 7)).toBe("short");
    expect(clip("漢字漢", 7)).toBe("漢字漢");
  });
});
