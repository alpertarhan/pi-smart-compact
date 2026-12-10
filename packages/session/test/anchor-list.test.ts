import { beforeAll, describe, expect, it } from "bun:test";
import { type ExtensionCommandContext, initTheme } from "@earendil-works/pi-coding-agent";
import { type Component, getKeybindings, stripTerminalSequences, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import type { AnchorQuery, AnchorRecord, NavigationPanelActions } from "../../shared/src/app/navigation-types.ts";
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
  availability?: { enabled?: boolean; pivot?: boolean; mutationBlocked?: string };
  editor?: (title: string, prefill?: string) => string | undefined;
  input?: () => string | undefined;
  confirm?: () => boolean;
  createResults?: Array<{ ok: boolean; message: string }>;
}

function harness(options: Options = {}) {
  const anchors = options.anchors ?? Array.from({ length: options.count ?? 3 }, (_, index) => anchor(index));
  const log = {
    list: [] as AnchorQuery[],
    create: [] as string[][],
    pivot: [] as Array<[string, string]>,
    notices: [] as Array<[string, string | undefined]>,
    editors: [] as Array<[string, string | undefined]>,
    confirms: [] as string[][],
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
    recall: () => Promise.withResolvers<never>().promise,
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
    guide: async () => "",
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
        log.openAtCall.push(["input", log.customOpen]);
        return options.input?.();
      },
      confirm: async (title: string, message: string) => {
        log.openAtCall.push(["confirm", log.customOpen]);
        log.confirms.push([title, message]);
        return options.confirm?.() ?? false;
      },
      notify: (message: string, type?: string) => { log.notices.push([message, type]); },
    },
  } as unknown as ExtensionCommandContext;
  const run = showAnchorList(ctx, actions);
  const shown = () => {
    if (!component) throw new Error("the list did not open");
    return stripTerminalSequences(component.render(80).join("\n"));
  };
  const press = (...keys: string[]) => {
    if (!component?.handleInput) throw new Error("the list did not open");
    for (const key of keys) component.handleInput(key);
  };
  return { run, log, shown, press, component: () => component };
}

describe("anchors list", () => {
  it("lists anchors in the order list() gives, with the title, key line and branch value", () => {
    const h = harness({
      anchors: [anchor(0), anchor(1, { onBranch: false, timestamp: "2026-09-26T08:30:00.000Z" }), anchor(2)],
    });
    const out = h.shown();
    expect(out).toContain("Smart compact anchors · 3");
    expect(out).toContain("↑↓ move · Enter return · v view · n mark this point · Esc close");
    expect(out.indexOf("anchor-0")).toBeLessThan(out.indexOf("anchor-1"));
    expect(out.indexOf("anchor-1")).toBeLessThan(out.indexOf("anchor-2"));
    expect(out).toContain("2026-09-27 10:00");
    expect(out).toContain("2026-09-26 08:30 · other branch");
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
    expect(h.log.confirms).toEqual([]);
  });

  it("returns after the list closed, needs a carryover, and asks for consent", async () => {
    const h = harness({ editor: () => "keep the parser fix", confirm: () => true });
    h.press(DOWN, ENTER);
    await h.run;
    expect(h.log.pivot).toEqual([["entry-1", "keep the parser fix"]]);
    expect(h.log.editors[0]?.[0]).toBe("Carry over to anchor-1: facts, decisions, next steps");
    expect(h.log.confirms[0]?.[0]).toBe("Return to anchor-1?");
    expect(h.log.confirms[0]?.[1]).toContain("keep the parser fix");
    expect(h.log.confirms[0]?.[1]).toContain("nothing is rolled back");
    expect(h.log.openAtCall).toEqual([["editor", false], ["confirm", false], ["pivot", false]]);
    expect(h.log.notices.at(-1)).toEqual(["Returned.", "info"]);
  });

  it("changes nothing when the carryover is empty, cancelled or the confirmation is declined", async () => {
    for (const editor of [() => "  \n ", () => undefined]) {
      const h = harness({ editor });
      h.press(ENTER);
      await h.run;
      expect(h.log.confirms).toEqual([]);
      expect(h.log.pivot).toEqual([]);
      expect(h.log.notices.length).toBe(1);
    }
    const declined = harness({ editor: () => "carry", confirm: () => false });
    declined.press(ENTER);
    await declined.run;
    expect(declined.log.pivot).toEqual([]);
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
    await h.run;
    expect(h.log.editors[0]?.[0]).toContain("anchor-1");
  });

  it("marks this point: an empty name does nothing", async () => {
    const h = harness({ input: () => "  " });
    h.press("n");
    await h.run;
    expect(h.log.editors).toEqual([]);
    expect(h.log.create).toEqual([]);
  });

  it("marks this point and shows a failed save, then reopens the editor with the text", async () => {
    const texts = ["parser works", "parser works (edited)"];
    const h = harness({
      input: () => "before-refactor",
      editor: () => texts.shift(),
      createResults: [{ ok: false, message: "Session is busy." }, { ok: true, message: "Anchor saved." }],
    });
    h.press("n");
    await h.run;
    expect(h.log.create).toEqual([["before-refactor", "parser works"], ["before-refactor", "parser works (edited)"]]);
    expect(h.log.editors.map(([, prefill]) => prefill)).toEqual([undefined, "parser works"]);
    expect(h.log.notices).toEqual([["Session is busy.", "error"], ["Anchor saved.", "info"]]);
    expect(h.log.openAtCall.every(([, open]) => !open)).toBe(true);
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
