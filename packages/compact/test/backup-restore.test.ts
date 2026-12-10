import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { listBackups, readConversationBackup, buildRestoreMessage } from "../src/utils/backups.ts";
import { getKeybindings } from "@earendil-works/pi-tui";
import { registerSmartCompactCommand } from "../src/app/register-smart-compact-command.ts";
import { resetConfigCache } from "../../shared/src/utils/config.ts";

let prevHome: string | undefined;
let tmp: string;

beforeEach(() => {
  prevHome = process.env.HOME;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sc-restore-"));
  process.env.HOME = tmp;
  resetConfigCache();
});
afterEach(() => {
  process.env.HOME = prevHome;
  resetConfigCache();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function writeBackup(name: string, date: string, session: string, body: string, leaf?: string): string {
  const dir = path.join(tmp, ".pi", "agent", "compact-backups");
  fs.mkdirSync(dir, { recursive: true });
  const fp = path.join(dir, name);
  fs.writeFileSync(fp, "# Smart Compact Backup\n# Date: " + date + "\n# Session: " + session + "\n"
    + (leaf ? "# Branch-Leaf: " + leaf + "\n" : "") + "\n" + body);
  return fp;
}

describe("listBackups", () => {
  it("returns [] when the backup dir does not exist", () => {
    expect(listBackups()).toEqual([]);
  });

  it("lists backups newest-first with parsed metadata", () => {
    writeBackup("s1-old.md", "2026-06-01T00:00:00.000Z", "s1", "old content");
    writeBackup("s1-new.md", "2026-06-02T00:00:00.000Z", "s1", "new content");
    const list = listBackups();
    expect(list.length).toBe(2);
    expect(list[0].date).toBe("2026-06-02T00:00:00.000Z");
    expect(list[1].date).toBe("2026-06-01T00:00:00.000Z");
    expect(list[0].sessionId).toBe("s1");
    expect(list[0].sizeBytes).toBeGreaterThan(0);
    expect(list[0].path).toContain("s1-new.md");
  });

  it("ignores files it does not own", () => {
    writeBackup("s1-x.md", "2026-06-01T00:00:00.000Z", "s1", "x");
    const dir = path.join(tmp, ".pi", "agent", "compact-backups");
    fs.writeFileSync(path.join(dir, "notes.txt"), "junk");
    fs.writeFileSync(path.join(dir, "user-notes.md"), "keep me");
    expect(listBackups().length).toBe(1);
  });

  it("falls back to filename when the header lacks a session", () => {
    const dir = path.join(tmp, ".pi", "agent", "compact-backups");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "orphan.md"), "# Smart Compact Backup\nno proper header here\n\nbody");
    const list = listBackups();
    expect(list.length).toBe(1);
    expect(list[0].sessionId).toBe("orphan.md");
  });
});

describe("readConversationBackup content", () => {
  it("strips the backup header and returns the conversation body", () => {
    const fp = writeBackup("s1.md", "2026-06-01T00:00:00.000Z", "s1", "## Goal\nDo the thing.\n\nMore body.");
    expect(readConversationBackup(fp)?.content ?? null).toBe("## Goal\nDo the thing.\n\nMore body.");
  });

  it("returns null for missing or foreign files", () => {
    expect(readConversationBackup(path.join(tmp, "nope.md"))?.content ?? null).toBeNull();
    const foreign = path.join(tmp, "notes.md");
    fs.writeFileSync(foreign, "private notes");
    expect(readConversationBackup(foreign)?.content ?? null).toBeNull();
  });

  it("returns null for an empty body", () => {
    const fp = writeBackup("empty.md", "2026-06-01T00:00:00.000Z", "s1", "");
    expect(readConversationBackup(fp)?.content ?? null).toBeNull();
  });
});

describe("buildRestoreMessage", () => {
  it("wraps content with a restore header and tags the source", () => {
    const m = buildRestoreMessage("## Goal\nDo thing.", "/path/bk.md");
    expect(m.customType).toBe("smart-compact-restore");
    expect(m.display).toBe(true);
    expect(m.content).toContain("Restored pre-compaction context");
    expect(m.content).toContain("## Goal\nDo thing.");
    expect(m.details.source).toBe("/path/bk.md");
    expect(typeof m.details.restoredAt).toBe("number");
  });

  it("preserves the original content verbatim (no truncation)", () => {
    const body = "line1\nline2\nline3";
    expect(buildRestoreMessage(body, "x").content).toContain(body);
  });
});

describe("/smart-compact undo", () => {
  function command(extra: Record<string, unknown> = {}) {
    let registered: { handler(args: string, ctx: unknown): Promise<void> } | undefined;
    registerSmartCompactCommand(
      { registerCommand: (_name: string, options: typeof registered) => { registered = options; } } as never,
      {} as never,
    );
    const calls = { sessions: 0, viewers: 0 };
    // Like Pi 1.9: the steps run inside newSession and fork, and a throw in one is fatal.
    const pi = { fatal: [] as unknown[], nextNotices: [] as Array<{ message: string; level: string }> };
    type Steps = { setup?: (sm: unknown) => Promise<void>; withSession?: (next: never) => Promise<void> };
    const replaced = async (steps: Steps = {}) => {
      const next = {
        hasUI: true, sessionManager: {}, sendMessage: (extra.sendMessage as (() => Promise<void>) ?? (async () => {})),
        ui: { notify: (message: string, level: string) => pi.nextNotices.push({ message, level }) },
      };
      try {
        await steps.setup?.(next);
        await steps.withSession?.(next as never);
      } catch (error) {
        pi.fatal.push(error);
      }
      return { cancelled: false };
    };
    // The first custom screen is the list; any later one is the viewer.
    const keys = { list: "" };
    const ctx = {
      hasUI: true, mode: "tui", waitForIdle: async () => {},
      modelRegistry: { getAvailable: () => [] },
      newSession: async (steps?: Steps) => { calls.sessions++; return replaced(steps); },
      fork: async (_id: string, steps?: Steps) => replaced(steps),
      ...extra,
      ui: {
        notify: () => {},
        custom: (factory: (...args: unknown[]) => { handleInput(data: string): void }) => new Promise<unknown>((resolve) => {
          const screen = factory({ requestRender: () => {}, terminal: { rows: 24, columns: 80 } }, { fg: (_c: string, t: string) => t, bold: (t: string) => t }, getKeybindings(), resolve);
          if (keys.list) { screen.handleInput(keys.list); keys.list = ""; } else { calls.viewers++; screen.handleInput("\x1b"); }
        }),
      },
    };
    return { run: (key: string) => { keys.list = key; return registered!.handler("undo", ctx); }, calls, pi };
  }

  it("Enter restores the selected backup and v opens the viewer instead", async () => {
    writeBackup("s1.md", "2026-06-01T00:00:00.000Z", "s1", "body");
    const restore = command();
    await restore.run("\r");
    expect(restore.calls).toEqual({ sessions: 1, viewers: 0 });
    expect(restore.pi.fatal).toEqual([]);
    expect(restore.pi.nextNotices).toEqual([{ message: "Restored backup into a new session", level: "info" }]);

    const view = command();
    await view.run("v");
    expect(view.calls).toEqual({ sessions: 0, viewers: 1 });
  });

  it("keeps Pi open when the restored backup cannot be queued in the new session", async () => {
    writeBackup("s1.md", "2026-06-01T00:00:00.000Z", "s1", "body");
    const restore = command({ sendMessage: async () => { throw new Error("queue is closed"); } });
    await restore.run("\r");
    expect(restore.calls.sessions).toBe(1);
    expect(restore.pi.fatal).toEqual([]);
    expect(restore.pi.nextNotices).toEqual([
      { message: "Opened a session but could not restore the backup: queue is closed", level: "error" },
    ]);
  });

  it("forks only a leaf this session still has, and otherwise restores into a new session", async () => {
    writeBackup("s1-leaf.md", "2026-06-01T00:00:00.000Z", "s1", "body", "leaf-1");
    let forks = 0;
    const fork = async () => { forks++; return { cancelled: false }; };
    const elsewhere = command({ fork, sessionManager: { getEntry: () => undefined } });
    await elsewhere.run("\r");
    expect(forks).toBe(0);
    expect(elsewhere.calls.sessions).toBe(1);

    const here = command({ fork, sessionManager: { getEntry: () => ({ id: "leaf-1" }) } });
    await here.run("\r");
    expect(forks).toBe(1);
    expect(here.calls.sessions).toBe(0);
  });
});
