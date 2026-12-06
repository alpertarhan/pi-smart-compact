import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  loadScopedCompactionState,
  resetStateSweepForTests,
  sweepStateStore,
  saveCompactionState,

} from "../src/utils/state.ts";
import {
  compactionStateFile,
  scopedCompactionStateFile,
} from "../packages/shared/src/infra/paths.ts";
import type { CompactionState } from "../packages/shared/src/types.ts";

const DAY = 24 * 60 * 60 * 1000;
const REAL_HOME = process.env.HOME;
let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "psc-sweep-"));
  process.env.HOME = home;
  resetStateSweepForTests();
});
afterEach(() => {
  process.env.HOME = REAL_HOME;
  fs.rmSync(home, { recursive: true, force: true });
});

function state(
  projectId: string,
  sessionId: string,
  head: string,
  updatedAt?: number,
): CompactionState {
  return {
    goal: "g",
    decisions: [],
    constraints: [],
    modifiedFiles: [],
    readFiles: [],
    deletedFiles: [],
    unresolvedErrors: [],
    resolvedErrors: [],
    openLoops: [],
    topics: [],
    nextActions: [],
    criticalContext: [],
    sessionType: "implementation",
    compactionVersion: "7.6.0",
    scope: { schemaVersion: 2, projectId, sessionId, branchHeadId: head },
    ...(updatedAt === undefined ? {} : { updatedAt }),
  } as CompactionState;
}

/** Write a snapshot with the given embedded updatedAt and an mtime of ageMs. */
function snap(
  project: string,
  session: string,
  head: string,
  updatedAgeMs: number | undefined,
  mtimeAgeMs: number,
): string {
  const file = scopedCompactionStateFile(project, session, head);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = state(
    project,
    session,
    head,
    updatedAgeMs === undefined ? undefined : Date.now() - updatedAgeMs,
  );
  fs.writeFileSync(file, JSON.stringify(body));
  touch(file, mtimeAgeMs);
  return file;
}
function touch(p: string, ageMs: number): void {
  const t = (Date.now() - ageMs) / 1000;
  fs.utimesSync(p, t, t);
}
const exists = (p: string) => fs.existsSync(p);
const wait = () => new Promise((r) => setTimeout(r, 30));

describe("state store sweep", () => {
  it("save schedules one sweep that deletes expired snapshots and keeps fresh ones", async () => {
    const expired = snap("p", "s", "old", 9 * DAY, 9 * DAY);
    const fresh = snap("p", "s", "new", 1 * DAY, 1 * DAY);
    expect(saveCompactionState("p", state("p", "s", "head"))).toBe(true);
    await wait();
    expect(exists(expired)).toBe(false);
    expect(exists(fresh)).toBe(true);
    expect(exists(scopedCompactionStateFile("p", "s", "head"))).toBe(true);
  });

  it("schedules only once per process", async () => {
    saveCompactionState("p", state("p", "s", "a"));
    await wait();
    const expired = snap("p", "s", "old", 9 * DAY, 9 * DAY);
    saveCompactionState("p", state("p", "s", "b"));
    await wait();
    expect(exists(expired)).toBe(true);
  });

  it("deletes by old updatedAt even when mtime is recent (but past the grace)", () => {
    const f = snap("p", "s", "a", 20 * DAY, 5 * 60 * 1000);
    sweepStateStore();
    expect(exists(f)).toBe(false);
  });

  it("keeps a snapshot with recent updatedAt and old mtime", () => {
    const f = snap("p", "s", "a", 1 * DAY, 30 * DAY);
    sweepStateStore();
    expect(exists(f)).toBe(true);
  });

  it("falls back to mtime when updatedAt is missing or the JSON is unparseable", () => {
    const missing = snap("p", "s", "a", undefined, 9 * DAY);
    const bad = scopedCompactionStateFile("p", "s", "b");
    fs.writeFileSync(bad, "{nope");
    touch(bad, 9 * DAY);
    const freshBad = scopedCompactionStateFile("p", "s", "c");
    fs.writeFileSync(freshBad, "{nope");
    touch(freshBad, 2 * DAY);
    sweepStateStore();
    expect(exists(missing)).toBe(false);
    expect(exists(bad)).toBe(false);
    expect(exists(freshBad)).toBe(true);
  });

  it("keeps a file younger than 60 s even if updatedAt is old", () => {
    const f = snap("p", "s", "a", 30 * DAY, 10 * 1000);
    sweepStateStore();
    expect(exists(f)).toBe(true);
  });

  it("never deletes the snapshot just written", () => {
    const f = snap("p", "s", "a", 30 * DAY, 30 * DAY);
    sweepStateStore(f);
    expect(exists(f)).toBe(true);
  });

  it("readOnly load deletes nothing, not even an expired snapshot", async () => {
    const expired = snap("p", "s", "a", 9 * DAY, 9 * DAY);
    const other = snap("p", "s2", "b", 9 * DAY, 9 * DAY);
    const loaded = loadScopedCompactionState(
      { projectId: "p", sessionId: "s", branchHeadId: "a" },
      [],
      { readOnly: true },
    );
    await wait();
    expect(loaded).toBeNull();
    expect(exists(expired)).toBe(true);
    expect(exists(other)).toBe(true);
  });

  it("removes empty session and project dirs, keeps non-empty ones", () => {
    const keepFile = snap("live", "s", "a", DAY, DAY);
    const emptySession = path.dirname(scopedCompactionStateFile("live", "e", "x"));
    const emptyProject = path.dirname(
      path.dirname(scopedCompactionStateFile("dead", "e", "x")),
    );
    fs.mkdirSync(emptySession, { recursive: true });
    fs.mkdirSync(path.dirname(scopedCompactionStateFile("dead", "e", "x")), {
      recursive: true,
    });
    for (const d of [emptySession, path.join(emptyProject, "e"), emptyProject])
      touch(d, 5 * 60 * 1000);
    sweepStateStore();
    expect(exists(emptySession)).toBe(false);
    expect(exists(emptyProject)).toBe(false);
    expect(exists(keepFile)).toBe(true);
  });

  it("removes dirs emptied by the same sweep", () => {
    const f = snap("p", "s", "a", 9 * DAY, 9 * DAY);
    touch(path.dirname(f), 5 * 60 * 1000);
    touch(path.dirname(path.dirname(f)), 5 * 60 * 1000);
    sweepStateStore();
    expect(exists(path.dirname(path.dirname(f)))).toBe(false);
  });

  it("keeps empty dirs younger than 60 s", () => {
    const dir = path.dirname(scopedCompactionStateFile("p", "s", "x"));
    fs.mkdirSync(dir, { recursive: true });
    sweepStateStore();
    expect(exists(dir)).toBe(true);
  });

  it("removes stale temp files and keeps fresh ones", () => {
    const dir = path.dirname(scopedCompactionStateFile("p", "s", "x"));
    fs.mkdirSync(dir, { recursive: true });
    const stale = path.join(dir, "a.json.tmp.123.abc");
    const fresh = path.join(dir, "b.json.tmp.123.abc");
    fs.writeFileSync(stale, "x");
    fs.writeFileSync(fresh, "x");
    touch(stale, 5 * 60 * 1000);
    sweepStateStore();
    expect(exists(stale)).toBe(false);
    expect(exists(fresh)).toBe(true);
  });

  it("age-sweeps the legacy top-level state file", () => {
    const old = compactionStateFile("legacy-old");
    const live = compactionStateFile("legacy-live");
    fs.mkdirSync(path.dirname(old), { recursive: true });
    fs.writeFileSync(old, JSON.stringify({ updatedAt: Date.now() - 9 * DAY }));
    fs.writeFileSync(live, JSON.stringify({ updatedAt: Date.now() - DAY }));
    touch(old, 9 * DAY);
    touch(live, 9 * DAY);
    sweepStateStore();
    expect(exists(old)).toBe(false);
    expect(exists(live)).toBe(true);
  });

  it("skips symlinks, leaving link and target untouched", () => {
    const target = path.join(home, "outside.json");
    fs.writeFileSync(target, JSON.stringify({ updatedAt: 1 }));
    touch(target, 30 * DAY);
    const dir = path.dirname(scopedCompactionStateFile("p", "s", "x"));
    fs.mkdirSync(dir, { recursive: true });
    const link = path.join(dir, "link.json");
    fs.symlinkSync(target, link);
    const dirLink = path.join(path.dirname(dir), "dirlink");
    const outsideDir = path.join(home, "outside-dir");
    fs.mkdirSync(outsideDir);
    fs.writeFileSync(path.join(outsideDir, "z.json"), JSON.stringify({ updatedAt: 1 }));
    touch(path.join(outsideDir, "z.json"), 30 * DAY);
    fs.symlinkSync(outsideDir, dirLink);
    sweepStateStore();
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(exists(target)).toBe(true);
    expect(fs.lstatSync(dirLink).isSymbolicLink()).toBe(true);
    expect(exists(path.join(outsideDir, "z.json"))).toBe(true);
  });

  it("a failing entry neither stops the sweep nor fails the save", async () => {
    const bad = snap("p", "a-locked", "x", 9 * DAY, 9 * DAY);
    const badDir = path.dirname(bad);
    const expired = snap("p", "z-open", "y", 9 * DAY, 9 * DAY);
    fs.chmodSync(badDir, 0o000);
    try {
      expect(saveCompactionState("p", state("p", "s", "head"))).toBe(true);
      await wait();
      expect(exists(expired)).toBe(false);
    } finally {
      fs.chmodSync(badDir, 0o755);
    }
  });

  it("keeps a snapshot whose updatedAt is a string, as the loader does", () => {
    const f = scopedCompactionStateFile("p", "s", "a");
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(
      f,
      JSON.stringify({ ...state("p", "s", "a"), updatedAt: "2026-01-01" }),
    );
    touch(f, 9 * DAY);
    sweepStateStore();
    expect(exists(f)).toBe(true);
    const loaded = loadScopedCompactionState(
      { projectId: "p", sessionId: "s", branchHeadId: "a" },
      ["a"],
      { readOnly: true },
    );
    expect(loaded?.scope?.branchHeadId).toBe("a");
  });

  it("rewind lookup still finds the nearest live ancestor after a sweep", () => {
    const live = snap("p", "s", "far", 1 * DAY, 1 * DAY);
    const expired = snap("p", "s", "near", 9 * DAY, 9 * DAY);
    sweepStateStore();
    expect(exists(expired)).toBe(false);
    expect(exists(live)).toBe(true);
    const loaded = loadScopedCompactionState(
      { projectId: "p", sessionId: "s", branchHeadId: "head" },
      ["far", "near"],
    );
    expect(loaded?.scope?.branchHeadId).toBe("far");
  });

  it("keeps a file that a save replaced between the read and the re-lstat", () => {
    const f = snap("p", "s", "a", 9 * DAY, 9 * DAY);
    const real = fs.lstatSync;
    let calls = 0;
    const spy = spyOn(fs, "lstatSync").mockImplementation(((
      p: fs.PathLike,
      ...rest: unknown[]
    ) => {
      if (p === f && ++calls === 2) {
        fs.writeFileSync(f, JSON.stringify(state("p", "s", "a", Date.now())));
        touch(f, 120 * 1000);
      }
      return (real as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.lstatSync);
    try {
      sweepStateStore();
    } finally {
      spy.mockRestore();
    }
    expect(calls).toBe(2);
    expect(exists(f)).toBe(true);
  });
});
