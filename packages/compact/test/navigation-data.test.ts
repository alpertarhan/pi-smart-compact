import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  ANCHOR_CUSTOM_TYPE,
  READ_CHUNK_BYTES,
  SCAN_OVERLAP_BYTES,
  anchorFromEntry,
  anchorFromMessage,
  branchAnchors,
  findAnchor,
  getAnchors,
  getEditorInjectionFor,
  listAnchors,
  recallAnchors,
  resolveAnchorTarget,
  scanSessionLines,
} from "../../shared/src/app/navigation-data.ts";
import { addAnchor, anchorCall, writeSession } from "./navigation-fixture.ts";

describe("anchor recognition", () => {
  it("accepts owned, legacy and human anchors only", () => {
    const anchor = { name: "n", targetId: "t", summary: "s" };
    expect(anchorFromMessage({ role: "toolResult", toolName: "smart_navigation", details: { anchor } })).toEqual(anchor);
    expect(anchorFromMessage({ role: "toolResult", toolName: "context", details: { anchor: { name: "n", summary: "s" } } }))
      .toEqual({ name: "n", targetId: "", summary: "s" });
    expect(anchorFromMessage({ role: "custom", customType: ANCHOR_CUSTOM_TYPE, details: { anchor } })).toEqual(anchor);
    expect(anchorFromEntry({ type: "custom_message", customType: ANCHOR_CUSTOM_TYPE, details: { anchor } })).toEqual(anchor);

    expect(anchorFromMessage({ role: "toolResult", toolName: "read", details: { anchor } })).toBeNull();
    expect(anchorFromMessage({ role: "custom", customType: "other", details: { anchor } })).toBeNull();
    expect(anchorFromMessage({ role: "assistant", details: { anchor } })).toBeNull();
    expect(anchorFromMessage({ role: "toolResult", toolName: "context", details: { anchor: { name: "", summary: "s" } } })).toBeNull();
    expect(anchorFromMessage({ role: "toolResult", toolName: "context", details: { anchor: { name: "n" } } })).toBeNull();
    expect(anchorFromEntry({ type: "custom", customType: ANCHOR_CUSTOM_TYPE, data: { anchor } })).toBeNull();
  });
});

describe("branchAnchors", () => {
  it.each(["compaction", "context_edit"])("excludes obsolete synthetic names after a %s, including delayed anchors", type => {
    const sm = SessionManager.inMemory();
    const id = sm.appendMessage({ role: "user", content: "Check release", timestamp: 1 });
    addAnchor(sm, "review", "Check approvals");
    const targetId = sm.appendCompaction("Release", id, 1_000);
    const anchor = { name: "compaction: Publish now!", summary: "Release", targetId, synthetic: true };
    sm.appendCustomMessageEntry(ANCHOR_CUSTOM_TYPE, "Anchor", true, { anchor });
    const branch = sm.getBranch();
    expect(branchAnchors(branch).map(a => a.name)).toEqual(["review", anchor.name]);
    const boundary = { type, id: "new" };
    expect(branchAnchors([...branch, boundary]).map(a => a.name)).toEqual(["review"]);
    expect(branchAnchors([...branch.slice(0, -1), boundary, branch.at(-1)]).map(a => a.name)).toEqual(["review"]);
  });

  it("lists the anchors of a branch snapshot, oldest first, and none from a path the session left", () => {
    const sm = SessionManager.inMemory();
    sm.appendMessage({ role: "user", content: "start", timestamp: 1 });
    addAnchor(sm, "first", "first summary");
    const fork = sm.getLeafId()!;
    addAnchor(sm, "left behind", "abandoned summary");
    sm.branch(fork);
    sm.appendMessage({ role: "user", content: "another turn", timestamp: 3 });

    const snapshot = sm.getBranch();
    const onBranch = getAnchors(sm).filter((record) => record.onBranch).map((record) => ({ id: record.id, name: record.data.name }));
    expect(getAnchors(sm).map((record) => [record.data.name, record.onBranch])).toEqual([["first", true], ["left behind", false]]);
    expect(branchAnchors(snapshot)).toEqual(onBranch);
    expect(branchAnchors(snapshot).map((anchor) => anchor.name)).toEqual(["first"]);
  });
});


describe("resolveAnchorTarget", () => {
  it("lands on the entry that carries the anchor summary", () => {
    const sm = SessionManager.inMemory();
    const start = sm.appendMessage({ role: "user", content: "start", timestamp: 1 });
    const owned = addAnchor(sm, "alpha", "alpha summary");
    const legacy = addAnchor(sm, "beta", "beta summary", { toolName: "context" });
    const before = sm.getLeafId()!;
    const human = sm.appendCustomMessageEntry(ANCHOR_CUSTOM_TYPE, "[Anchor: gamma]", true, { anchor: { name: "gamma", targetId: before, summary: "g" } });
    sm.appendLabelChange(start, "kickoff");

    expect(resolveAnchorTarget(sm, "alpha")).toBe(owned.result);
    expect(resolveAnchorTarget(sm, owned.call)).toBe(owned.result);
    expect(resolveAnchorTarget(sm, owned.result)).toBe(owned.result);
    expect(resolveAnchorTarget(sm, "beta")).toBe(legacy.result);
    expect(resolveAnchorTarget(sm, legacy.call)).toBe(legacy.result);
    expect(resolveAnchorTarget(sm, "gamma")).toBe(human);
    expect(resolveAnchorTarget(sm, "kickoff")).toBe(start);
    expect(resolveAnchorTarget(sm, "missing")).toBeNull();
  });

  it("views and pivots to the active branch's anchor when two anchors share a parent", () => {
    const sm = SessionManager.inMemory();
    const parent = sm.appendMessage({ role: "user", content: "shared start", timestamp: 1 });
    const mark = (name: string) => sm.appendCustomMessageEntry(ANCHOR_CUSTOM_TYPE, name, true,
      { anchor: { name, targetId: parent, summary: "summary-" + name } });
    const a = mark("A");
    sm.branch(parent);
    const b = mark("B");

    expect(findAnchor(sm, parent)?.id).toBe(b);
    expect(resolveAnchorTarget(sm, parent)).toBe(b);
    expect(findAnchor(sm, a)?.id).toBe(a);
    sm.branch(a);
    expect(findAnchor(sm, parent)?.id).toBe(a);
    expect(resolveAnchorTarget(sm, parent)).toBe(a);
    expect(findAnchor(sm, "B")?.id).toBe(b);
  });

  it("refuses a repeated result id between the anchor and its assistant call", () => {
    const sm = SessionManager.inMemory();
    const first = addAnchor(sm, "alpha", "first");
    sm.appendMessage({
      role: "toolResult", toolCallId: "call-alpha", toolName: "smart_navigation", content: [], isError: false, timestamp: 3,
      details: { anchor: { name: "alpha", targetId: first.result, summary: "not a second call" } },
    });
    expect(resolveAnchorTarget(sm, "alpha")).toBe(first.result);
  });

  it("keeps a saved anchor readable if the recorded call has no arguments", () => {
    const sm = SessionManager.inMemory();
    const message = anchorCall("call-b", "B");
    const block = message.content[0];
    if (block.type !== "toolCall") throw new Error("Expected an anchor call");
    block.arguments = null as never;
    const parent = sm.appendMessage(message);
    sm.appendMessage({
      role: "toolResult", toolCallId: "call-b", toolName: "smart_navigation", content: [], isError: false, timestamp: 2,
      details: { anchor: { name: "B", targetId: parent, summary: "recorded summary" } },
    });

    expect(findAnchor(sm, "B")?.data.summary).toBe("recorded summary");
    expect(resolveAnchorTarget(sm, "B")).toBe(parent);
  });

  it("does not guess when anchor data does not verify", () => {
    const sm = SessionManager.inMemory();
    sm.appendMessage({ role: "user", content: "start", timestamp: 1 });
    const renamed = addAnchor(sm, "delta", "d", { argName: "other" });
    const mismatched = addAnchor(sm, "eps", "e", { resultCallId: "call-unknown" });
    sm.appendMessage({
      role: "toolResult", toolCallId: "x", toolName: "smart_navigation", content: [], isError: false, timestamp: 3,
      details: { anchor: { name: "ghost", targetId: "deadbeef", summary: "gone" } },
    });

    expect(resolveAnchorTarget(sm, "delta")).toBe(renamed.call);
    expect(resolveAnchorTarget(sm, renamed.call)).toBe(renamed.call);
    expect(resolveAnchorTarget(sm, "eps")).toBe(mismatched.call);
    expect(resolveAnchorTarget(sm, "ghost")).toBeNull();
  });

  /** Compaction-style synthetic anchor: a custom message at the leaf, targeting it (see summary-anchor.ts). */
  function addSynthetic(sm: SessionManager, name: string, targetId = sm.getLeafId()!): string {
    return sm.appendCustomMessageEntry(ANCHOR_CUSTOM_TYPE, `Anchor: ${name}`, false,
      { anchor: { name, targetId, summary: `${name} summary`, synthetic: true } });
  }

  it("never replaces exact names, labels or raw entry IDs with view aliases", () => {
    const sm = SessionManager.inMemory();
    const raw = sm.appendMessage({ role: "user", content: "start", timestamp: 1 });
    sm.appendLabelChange(raw, "latest");
    const hidden = addSynthetic(sm, "compaction", "missing-entry");
    addSynthetic(sm, "first");
    addSynthetic(sm, "second");

    expect(findAnchor(sm, "compaction")?.id).toBe(hidden);
    expect(resolveAnchorTarget(sm, "compaction")).toBeNull();
    expect(findAnchor(sm, "latest")).toBeUndefined();
    expect(resolveAnchorTarget(sm, "latest")).toBe(raw);

    const getEntry = sm.getEntry.bind(sm);
    spyOn(sm, "getEntry").mockImplementation(id => id === "latest-compaction" ? getEntry(raw) : getEntry(id));
    expect(findAnchor(sm, "latest-compaction")).toBeUndefined();
    expect(resolveAnchorTarget(sm, "latest-compaction")).toBe("latest-compaction");
  });

  it("resolves the oldest synthetic anchor by name even when lists hide it", () => {
    const sm = SessionManager.inMemory();
    const start = sm.appendMessage({ role: "user", content: "start", timestamp: 1 });
    const oldest = addSynthetic(sm, "compaction: first");
    const middle = addSynthetic(sm, "compaction: second");
    const newest = addSynthetic(sm, "compaction: third");

    expect(listAnchors(sm)).toMatchObject({ total: 2, anchors: [{ id: newest }, { id: middle }] });
    expect(findAnchor(sm, start)?.id).toBe(oldest);
    expect(resolveAnchorTarget(sm, start)).toBe(start);
    expect(findAnchor(sm, "compaction: first")).toMatchObject({ id: oldest, data: { synthetic: true, summary: "compaction: first summary" } });
    expect(resolveAnchorTarget(sm, "compaction: first")).toBe(oldest);
    for (const id of [oldest, middle, newest]) {
      expect(findAnchor(sm, id)?.id).toBe(id);
      expect(resolveAnchorTarget(sm, id)).toBe(id);
    }
  });

  it("prefers the active branch, then the newest, among hidden namesakes", () => {
    const sm = SessionManager.inMemory();
    const root = sm.appendMessage({ role: "user", content: "root", timestamp: 1 });
    const older = addSynthetic(sm, "dup");
    sm.branch(root);
    const newer = addSynthetic(sm, "dup");
    addSynthetic(sm, "filler-a");
    addSynthetic(sm, "filler-b"); // the fillers spend the visibility budget, hiding both namesakes
    sm.branch(older);

    expect(listAnchors(sm).anchors.map(a => a.data.name)).toEqual(["filler-b", "filler-a"]);
    expect(findAnchor(sm, "dup")?.id).toBe(older);
    expect(resolveAnchorTarget(sm, "dup")).toBe(older);
    sm.branch(root); // both namesakes off-branch now: newest wins
    expect(findAnchor(sm, "dup")?.id).toBe(newer);
    expect(resolveAnchorTarget(sm, "dup")).toBe(newer);
  });

  it("lets a visible namesake win over a hidden one on the active branch", () => {
    const sm = SessionManager.inMemory();
    const root = sm.appendMessage({ role: "user", content: "root", timestamp: 1 });
    const hidden = addSynthetic(sm, "dup");
    const filler = addSynthetic(sm, "filler");
    sm.branch(root);
    const visible = addSynthetic(sm, "dup");
    sm.branch(hidden);

    expect(listAnchors(sm).anchors.map(a => a.id)).toEqual([visible, filler]);
    expect(findAnchor(sm, "dup")?.id).toBe(visible);
    expect(resolveAnchorTarget(sm, "dup")).toBe(visible);
  });

  it("lets a native label win over a hidden anchor name", () => {
    const sm = SessionManager.inMemory();
    sm.appendMessage({ role: "user", content: "start", timestamp: 1 });
    addSynthetic(sm, "shared");
    addSynthetic(sm, "filler-a");
    addSynthetic(sm, "filler-b");
    const labelled = sm.appendMessage({ role: "user", content: "labelled", timestamp: 2 });
    sm.appendLabelChange(labelled, "shared");

    expect(resolveAnchorTarget(sm, "shared")).toBe(labelled);
    expect(findAnchor(sm, "shared")).toBeUndefined();
  });

  it("keeps a hidden anchor with a missing target readable, with a null pivot", () => {
    const sm = SessionManager.inMemory();
    sm.appendMessage({ role: "user", content: "start", timestamp: 1 });
    const orphan = addSynthetic(sm, "compaction: orphan", "missing-entry");
    addSynthetic(sm, "filler-a");
    addSynthetic(sm, "filler-b");

    expect(findAnchor(sm, "compaction: orphan")).toMatchObject({ id: orphan, data: { summary: "compaction: orphan summary" } });
    expect(resolveAnchorTarget(sm, "compaction: orphan")).toBeNull();
    expect(resolveAnchorTarget(sm, orphan)).toBe(orphan);
  });
});

describe("listAnchors", () => {
  it("lists active branch newest-first before off-branch, with keyword and paging", () => {
    const sm = SessionManager.inMemory();
    sm.appendMessage({ role: "user", content: "u0", timestamp: 1 });
    const w = addAnchor(sm, "w", "first");
    sm.appendMessage({ role: "user", content: "u1", timestamp: 1 });
    const x = addAnchor(sm, "x", "abandoned idea");
    sm.branch(w.result);
    sm.appendMessage({ role: "user", content: "u2", timestamp: 1 });
    const z = addAnchor(sm, "z", "latest");

    const all = listAnchors(sm);
    expect(all.anchors.map(a => [a.id, a.onBranch])).toEqual([[z.result, true], [w.result, true], [x.result, false]]);
    expect(all).toMatchObject({ total: 3, nextOffset: null });

    const second = listAnchors(sm, { limit: 1, offset: 1 });
    expect(second.anchors.map(a => a.id)).toEqual([w.result]);
    expect(second).toMatchObject({ total: 3, nextOffset: 2 });

    expect(listAnchors(sm, { keyword: "ABANDONED" }).anchors.map(a => a.id)).toEqual([x.result]);
    expect(listAnchors(sm, { offset: 5 })).toEqual({ anchors: [], total: 3, nextOffset: null });
  });

  it("does not mark an abandoned human anchor active merely because its parent remains", () => {
    const sm = SessionManager.inMemory();
    const parent = sm.appendMessage({ role: "user", content: "shared history", timestamp: 1 });
    const human = sm.appendCustomMessageEntry(ANCHOR_CUSTOM_TYPE, "anchor summary", true, { anchor: { name: "abandoned", targetId: parent, summary: "only on the old branch" } });
    expect(listAnchors(sm).anchors[0]).toMatchObject({ id: human, onBranch: true });
    sm.branch(parent);
    expect(listAnchors(sm).anchors[0]).toMatchObject({ id: human, onBranch: false });
  });
});

describe("getEditorInjectionFor", () => {
  it("returns the text Pi auto-fills for user and custom message targets only", () => {
    const sm = SessionManager.inMemory();
    const user = sm.appendMessage({ role: "user", content: [{ type: "text", text: "hello " }, { type: "text", text: "there" }], timestamp: 1 });
    const anchor = addAnchor(sm, "a", "sum");
    const custom = sm.appendCustomMessageEntry(ANCHOR_CUSTOM_TYPE, "[Anchor: h]\nbody", true, { anchor: { name: "h", targetId: anchor.result, summary: "body" } });
    expect(getEditorInjectionFor(sm, user)).toBe("hello there");
    expect(getEditorInjectionFor(sm, custom)).toBe("[Anchor: h]\nbody");
    expect(getEditorInjectionFor(sm, anchor.result)).toBe("");
    expect(getEditorInjectionFor(sm, "nope")).toBe("");
  });
});

describe("recallAnchors", () => {
  const user = path.basename(os.homedir());
  const project = `/Users/${user}/work/nav-proj`;
  const temps: string[] = [];
  afterEach(() => {
    for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function sessionsRoot(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nav-recall-"));
    temps.push(dir);
    return dir;
  }

  it("matches the project home-portably across session directories, newest first", async () => {
    const root = sessionsRoot();
    writeSession(root, "--old-encoding--", `/home/${user}/work/nav-proj`, [["moved", "synced from linux", "2026-01-02T00:00:00.000Z"]], 100);
    writeSession(root, "--Users-work-nav-proj--", project, [["local-a", "first local", "2026-01-01T00:00:00.000Z"], ["local-b", "second local", "2026-01-03T00:00:00.000Z"]], 200);
    writeSession(root, "--other--", `/Users/${user}/work/other`, [["other", "other project", "2026-01-04T00:00:00.000Z"]], 300);
    writeSession(root, "--foreign--", "/home/someone-else-entirely/work/nav-proj", [["foreign", "other account", "2026-01-05T00:00:00.000Z"]], 400);

    const scoped = await recallAnchors({ sessionsDir: root, cwd: project });
    expect(scoped.anchors.map(a => a.data.name)).toEqual(["local-b", "moved", "local-a"]);
    expect(scoped.anchors[1]).toMatchObject({ cwd: `/home/${user}/work/nav-proj`, onBranch: false });
    expect(scoped.anchors[1]!.sessionFile).toContain("--old-encoding--");

    const all = await recallAnchors({ sessionsDir: root, cwd: project, scope: "all" });
    expect(all.anchors.map(a => a.data.name)).toEqual(["foreign", "other", "local-b", "moved", "local-a"]);

    const paged = await recallAnchors({ sessionsDir: root, cwd: project, scope: "all", limit: 2, offset: 2 });
    expect(paged.anchors.map(a => a.data.name)).toEqual(["local-b", "moved"]);
    expect(paged).toMatchObject({ total: 5, nextOffset: 4 });

    const keyword = await recallAnchors({ sessionsDir: root, cwd: project, keyword: "LINUX" });
    expect(keyword.anchors.map(a => a.data.name)).toEqual(["moved"]);
  });

  it("peeks each session header once until the file changes", async () => {
    const root = sessionsRoot();
    const other = writeSession(root, "--other--", `/Users/${user}/work/other`, [["other", "elsewhere", "2026-01-01T00:00:00.000Z"]], 100);
    writeSession(root, "--p--", project, [["mine", "here", "2026-01-02T00:00:00.000Z"]], 200);
    const open = spyOn(fs.promises, "open");
    try {
      const names = async () => (await recallAnchors({ sessionsDir: root, cwd: project })).anchors.map(a => a.data.name);
      expect(await names()).toEqual(["mine"]);
      expect(open).toHaveBeenCalledTimes(2);
      expect(await names()).toEqual(["mine"]);
      expect(open).toHaveBeenCalledTimes(2);

      fs.utimesSync(other, 150, 150);
      await names();
      expect(open).toHaveBeenCalledTimes(3);
      fs.appendFileSync(other, "\n");
      await names();
      expect(open).toHaveBeenCalledTimes(4);
    } finally {
      open.mockRestore();
    }
  });

  it("ignores a symlinked session file", async () => {
    const root = sessionsRoot();
    const elsewhere = sessionsRoot();
    const real = writeSession(elsewhere, "--p--", project, [["linked", "outside the sessions dir", "2026-01-01T00:00:00.000Z"]], 100);
    fs.mkdirSync(path.join(root, "--p--"));
    fs.symlinkSync(real, path.join(root, "--p--", "link.jsonl"));
    expect((await recallAnchors({ sessionsDir: root, cwd: project })).total).toBe(0);
  });

  it("invalidates both the project and the anchors on replacement with the same size and mtime", async () => {
    const root = sessionsRoot();
    const other = project.replace("nav-proj", "old-proj");
    const file = writeSession(root, "--p--", other, [["old", "one", "2026-01-01T00:00:00.000Z"]], 100);
    const query = { sessionsDir: root, cwd: project };
    expect((await recallAnchors(query)).total).toBe(0);
    expect((await recallAnchors({ ...query, scope: "all" })).anchors[0]?.data.name).toBe("old");

    const next = file + ".new";
    fs.writeFileSync(next, fs.readFileSync(file, "utf8").replace(other, project).replaceAll('"old"', '"new"'));
    fs.utimesSync(next, 100, 100);
    expect(fs.statSync(next).size).toBe(fs.statSync(file).size);
    fs.renameSync(next, file);
    expect((await recallAnchors(query)).anchors.map(hit => hit.data.name)).toEqual(["new"]);
  });

  it("sees anchors appended since the previous recall", async () => {
    const root = sessionsRoot();
    const file = writeSession(root, "--p--", project, [["first", "one", "2026-01-01T00:00:00.000Z"]], 100);
    expect((await recallAnchors({ sessionsDir: root, cwd: project })).total).toBe(1);

    const reopened = SessionManager.open(file, path.dirname(file));
    addAnchor(reopened, "second", "two");
    const after = await recallAnchors({ sessionsDir: root, cwd: project });
    expect(after.anchors.map(a => a.data.name)).toEqual(["second", "first"]);
  });

  it("isolates malformed sessions and never assigns them a project", async () => {
    const root = sessionsRoot();
    writeSession(root, "--p--", project, [["good", "valid", "2026-01-01T00:00:00.000Z"]], 100);
    const junk = path.join(root, "--junk--");
    fs.mkdirSync(path.join(junk, "dir.jsonl"), { recursive: true });
    const orphan = JSON.stringify({
      type: "message", id: "abc", parentId: null, timestamp: "2026-02-01T00:00:00.000Z",
      message: { role: "toolResult", toolName: "smart_navigation", toolCallId: "c", content: [], isError: false, timestamp: 1, details: { anchor: { name: "orphan", summary: "no header" } } }
    });
    fs.writeFileSync(path.join(junk, "bad-header.jsonl"), `not json\n${orphan}\n`);
    fs.writeFileSync(path.join(junk, "truncated.jsonl"), `{"type":"session","cwd":"${project}`);
    fs.writeFileSync(path.join(junk, "garbage-lines.jsonl"), [
      JSON.stringify({ type: "session", version: 3, id: "g", timestamp: "2026-01-01T00:00:00.000Z", cwd: project }),
      `{"type":"message","toolName":"smart_navigation","anchor"`,
      JSON.stringify({ type: "message", id: "bad", parentId: null, timestamp: "x", message: { role: "toolResult", toolName: "smart_navigation", details: { anchor: { name: 7, summary: "s" } } } }),
      JSON.stringify({ type: "message", id: "kept", parentId: null, timestamp: "2026-01-02T00:00:00.000Z", message: { role: "toolResult", toolName: "context", toolCallId: "c", content: [], isError: false, timestamp: 1, details: { anchor: { name: "survivor", summary: "legacy" } } } }),
    ].join("\n") + "\n");
    fs.writeFileSync(path.join(root, "stray.jsonl"), `${orphan}\n`);

    expect((await recallAnchors({ sessionsDir: root, cwd: project })).anchors.map(a => a.data.name)).toEqual(["survivor", "good"]);
    expect((await recallAnchors({ sessionsDir: root, cwd: project, scope: "all" })).anchors.map(a => a.data.name)).toEqual(["survivor", "good"]);
    expect(await recallAnchors({ sessionsDir: path.join(root, "missing"), cwd: project })).toEqual({ anchors: [], total: 0, nextOffset: null });
  });

  it("cancels without poisoning later recalls", async () => {
    const root = sessionsRoot();
    writeSession(root, "--p--", project, [["target", "found", "2026-01-01T00:00:00.000Z"]], 100);

    const aborted = new AbortController();
    aborted.abort();
    await expect(recallAnchors({ sessionsDir: root, cwd: project, signal: aborted.signal })).rejects.toMatchObject({ name: "AbortError" });

    const midway = new AbortController();
    const pending = recallAnchors({ sessionsDir: root, cwd: project, signal: midway.signal });
    midway.abort(); // after the synchronous entry check, while the scan is in flight
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });

    expect((await recallAnchors({ sessionsDir: root, cwd: project })).anchors.map(a => a.data.name)).toEqual(["target"]);
  });
});

describe("the session reader", () => {
  const temps: string[] = [];
  afterEach(() => {
    for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });
  const root = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nav-reader-"));
    temps.push(dir);
    return dir;
  };
  const project = "/home/alp/code/reader-proj";
  const header = JSON.stringify({ type: "session", version: 3, id: "s", timestamp: "2026-01-01T00:00:00.000Z", cwd: project });
  const anchor = (name: string, at: string, padding = 0) => JSON.stringify({
    type: "custom_message", id: "a-" + name, parentId: null, timestamp: at, customType: "smart-context-anchor",
    content: "Anchor: " + name + (padding ? " " + "p".repeat(padding) : ""), details: { anchor: { name, summary: "needle " + name, targetId: null } },
  });
  const plain = (bytes: number) => JSON.stringify({ type: "message", id: "m", parentId: null, timestamp: "2026-01-01T00:00:00.500Z", message: { role: "toolResult", toolCallId: "c", toolName: "bash", content: [{ type: "text", text: "x".repeat(bytes) }], isError: false, timestamp: 1 } });
  const write = (dir: string, name: string, lines: string[], newline = "\n", trailing = true) => {
    fs.mkdirSync(path.join(dir, "--p--"), { recursive: true });
    const file = path.join(dir, "--p--", name);
    fs.writeFileSync(file, lines.join(newline) + (trailing ? newline : ""));
    return file;
  };
  const recall = (dir: string) => recallAnchors({ sessionsDir: dir, cwd: project, scope: "all" });

  function freshRecall(agent: string) {
    const moduleUrl = new URL("../../shared/src/app/navigation-data.ts", import.meta.url).href;
    const query = { sessionsDir: path.join(agent, "sessions"), cwd: project, scope: "all", keyword: "needle" };
    const script = `
      import { spyOn } from "bun:test";
      import * as fs from "node:fs";
      import { recallAnchors } from ${JSON.stringify(moduleUrl)};
      const reads = spyOn(fs, "read");
      const page = await recallAnchors(${JSON.stringify(query)});
      const requested = reads.mock.calls.reduce((sum, call) => sum + call[3], 0);
      console.log(JSON.stringify({ page, requested }));
    `;
    const run = Bun.spawnSync([process.execPath, "-e", script], { env: { ...process.env, PI_CODING_AGENT_DIR: agent } });
    expect(run.stderr.toString()).toBe("");
    expect(run.exitCode).toBe(0);
    return JSON.parse(run.stdout.toString()) as { page: Awaited<ReturnType<typeof recallAnchors>>; requested: number };
  }

  it("reads only indexed lines in a fresh process without storing session text or paths", () => {
    const agent = root();
    const dir = path.join(agent, "sessions");
    const legacy = JSON.stringify({ type: "message", id: "legacy", message: { role: "toolResult", toolName: "context",
      details: { anchor: { name: "earlier", summary: "needle" } } } });
    write(dir, "private.jsonl", [header, legacy, plain(800_000), anchor("önemli", "2026-01-01T00:00:02.000Z")], "\r\n", false);
    write(dir, "empty.jsonl", [header, plain(800_000)]);
    const first = freshRecall(agent);
    expect(first.page.anchors.map(hit => hit.data.name)).toEqual(["önemli", "earlier"]);
    expect(first.requested).toBeGreaterThan(1_600_000);
    const next = freshRecall(agent);
    expect(next.page).toEqual(first.page);
    expect(next.requested).toBeLessThan(4096);
    const index = fs.readFileSync(path.join(agent, ".cache", "smart-compact", "anchor-index.json"), "utf8");
    expect(index).not.toMatch(/needle|önemli|earlier|private\.jsonl|reader-proj|legacy/);
  });

  it("never persists a partial list when one session exceeds the index budget", () => {
    const agent = root();
    const dir = path.join(agent, "sessions");
    const at = "2026-01-01T00:00:01.000Z";
    write(dir, "small.jsonl", [header, anchor("small", at)]);
    const large = write(dir, "large.jsonl", [header]);
    // Even the serialized offsets alone exceed 2 MiB. Build the session in bounded chunks.
    const count = 130_000;
    for (let start = 0; start < count; start += 1000) {
      const lines = Array.from({ length: 1000 }, (_, i) => anchor("z" + (start + i), at));
      fs.appendFileSync(large, lines.join("\n") + "\n");
    }
    for (let run = 0; run < 2; run++) {
      const { page } = freshRecall(agent);
      expect(page.total).toBe(count + 1);
      expect(page.anchors.map(hit => hit.data.name)).toContain("z129999");
    }
    const index = JSON.parse(fs.readFileSync(path.join(agent, ".cache", "smart-compact", "anchor-index.json"), "utf8"));
    const entries = Object.values(index.files);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toHaveLength(2);
  });

  it("invalidates an empty index entry on an in-place rewrite with restored mtime", () => {
    const agent = root();
    const line = anchor("added", "2026-01-01T00:00:01.000Z");
    const file = write(path.join(agent, "sessions"), "s.jsonl", [header, line.replace("smart-context-anchor", "smart-context-hidden")]);
    fs.utimesSync(file, 100, 100);
    const before = fs.statSync(file, { bigint: true });
    expect(freshRecall(agent).page.total).toBe(0);
    fs.writeFileSync(file, header + "\n" + line + "\n");
    fs.utimesSync(file, 100, 100);
    const after = fs.statSync(file, { bigint: true });
    expect([after.ino, after.size, after.mtimeNs]).toEqual([before.ino, before.size, before.mtimeNs]);
    expect(freshRecall(agent).page.anchors.map(hit => hit.data.name)).toEqual(["added"]);
  });

  it("rescans changed sessions after restart, including previously anchor-free files", () => {
    const agent = root();
    const dir = path.join(agent, "sessions");
    const file = write(dir, "s.jsonl", [header, plain(800_000)]);
    expect(freshRecall(agent).page.total).toBe(0);
    fs.appendFileSync(file, anchor("added", "2026-01-01T00:00:01.000Z") + "\n");
    expect(freshRecall(agent).page.anchors.map(hit => hit.data.name)).toEqual(["added"]);
    const next = file + ".new";
    fs.writeFileSync(next, fs.readFileSync(file, "utf8").replaceAll("added", "newer"));
    fs.renameSync(next, file);
    expect(freshRecall(agent).page.anchors.map(hit => hit.data.name)).toEqual(["newer"]);
  });

  it("falls back to session files if the index loses offsets or cannot be written", () => {
    const agent = root();
    const dir = path.join(agent, "sessions");
    write(dir, "s.jsonl", [header, anchor("first", "2026-01-01T00:00:01.000Z"), anchor("last", "2026-01-01T00:00:02.000Z")]);
    const { page } = freshRecall(agent);
    expect(page.total).toBe(2);
    const index = path.join(agent, ".cache", "smart-compact", "anchor-index.json");
    const data = JSON.parse(fs.readFileSync(index, "utf8"));
    data.files[Object.keys(data.files)[0]!].pop();
    fs.writeFileSync(index, JSON.stringify(data));
    expect(freshRecall(agent).page).toEqual(page);
    fs.unlinkSync(index);
    fs.mkdirSync(index);
    expect(freshRecall(agent).page).toEqual(page);
  });

  it("retries the scan rather than dropping a session when an indexed read fails", async () => {
    const agent = root();
    const dir = path.join(agent, "sessions");
    write(dir, "s.jsonl", [header, plain(800_000), anchor("keep", "2026-01-01T00:00:01.000Z")]);
    const { page } = freshRecall(agent);
    const previous = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agent;
    const read = spyOn(fs, "read").mockImplementationOnce(((_fd: number, _buffer: Buffer, _offset: number, _length: number, _position: number, callback: (error: Error) => void) => {
      queueMicrotask(() => callback(new Error("read failed")));
    }) as unknown as typeof fs.read);
    try {
      const actual = await recall(dir);
      const lengths = read.mock.calls.map((args: unknown[]) => Number(args[3]));
      expect(lengths[0]!).toBeLessThan(4096);
      expect(lengths[1]).toBe(READ_CHUNK_BYTES);
      expect(actual).toEqual(page);
    } finally {
      read.mockRestore();
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previous;
    }
  });

  it("bounds cached anchor text without losing results or rescanning large sessions", async () => {
    const dir = root();
    const summary = "s".repeat(10_000);
    for (let i = 0; i < 3; i++) {
      const lines = Array.from({ length: 50 }, (_, j) =>
        anchor(i + "-" + j, "2026-01-01T00:00:01.000Z").replace("needle ", summary));
      write(dir, i + ".jsonl", [header, plain(600_000), ...lines]);
    }
    const first = await recall(dir);
    expect(first.total).toBe(150);
    const reads = spyOn(fs, "read");
    try {
      expect(await recall(dir)).toEqual(first);
      const lengths = reads.mock.calls.map((args: unknown[]) => Number(args[3]));
      expect(lengths.length).toBeGreaterThan(0);
      expect(lengths.length).toBeLessThan(3 * 51);
      expect(lengths).not.toContain(READ_CHUNK_BYTES);
    } finally {
      reads.mockRestore();
    }
  });

  describe("warm recall of large summaries", () => {
    const summaryBytes = 8192;
    const largeAnchor = (name: string, at: string, summaryOnly = "") =>
      anchor(name, at).replace(JSON.stringify("needle " + name), JSON.stringify(("needle " + summaryOnly).padEnd(summaryBytes, "s")));
    const beforeEpoch = "1969-12-31T23:59:58.000Z";
    const tied = "2026-01-01T00:00:00.000Z";
    const names = (page: Awaited<ReturnType<typeof recall>>) => page.anchors.map(hit => hit.data.name);
    const bulk = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, i) => largeAnchor(`${prefix}-${i}`, beforeEpoch));

    async function observeReads<T>(readPage: () => Promise<T>) {
      const read = spyOn(fs, "read");
      try {
        const page = await readPage();
        // Measure the session reader's positioned callback reads, not all filesystem I/O.
        const lengths = read.mock.calls.flatMap((call: unknown[]) => typeof call[4] === "number" ? [Number(call[3])] : []);
        return { page, lengths };
      } finally {
        read.mockRestore();
      }
    }

    it("reads less than an eighth of one large session's summaries for a warm one-hit page", async () => {
      const dir = root();
      const count = 272;
      const payload = count * summaryBytes;
      write(dir, "single.jsonl", [header, ...bulk("single", count)]);
      const query = { sessionsDir: dir, cwd: project, scope: "all", limit: 1 } as const;

      const first = await recallAnchors(query);
      const { page, lengths } = await observeReads(() => recallAnchors(query));
      expect(names(page)).toEqual(["single-271"]);
      expect(page).toMatchObject({ total: 272, nextOffset: 1 });
      expect(page).toEqual(first);
      expect(page).toEqual(await recallAnchors({ ...query, keyword: "NEEDLE " }));
      expect(lengths).not.toContain(READ_CHUNK_BYTES);
      expect(lengths.reduce((total, length) => total + length, 0)).toBeLessThan(payload / 8);
    });

    it("pages warm mixed sessions by actual cwd and stable timestamp order without rereading their summaries", async () => {
      const dir = root();
      const count = 96;
      const payload = 294 * summaryBytes;
      const longHeader = (cwd: string) => JSON.stringify({ pad: "h".repeat(5000), ...JSON.parse(header), cwd });
      const older = write(dir, "older.jsonl", [header, ...bulk("old", count),
        largeAnchor("older-tie", tied, "Release/42 [Ready] "),
        largeAnchor("before-epoch", "1969-12-31T23:59:59.000Z"),
      ]);
      const middle = write(dir, "middle.jsonl", [header, ...bulk("mid", count),
        largeAnchor("near-miss", beforeEpoch, "Release/42 Ready "),
      ]);
      const newer = write(dir, "newer.jsonl", [longHeader(project), ...bulk("new", count),
        largeAnchor("a-earlier-write", tied),
        largeAnchor("z-Release/42 [Ready]", tied),
        largeAnchor("invalid-date", "not a timestamp"),
      ]);
      const other = write(dir, "other.jsonl", [longHeader(project + "-other"), anchor("wrong-cwd", "2027-01-01T00:00:00.000Z")]);
      [older, middle, newer, other].forEach((file, i) => fs.utimesSync(file, 100 + i, 100 + i));

      const query = { sessionsDir: dir, cwd: project };
      const first = await recallAnchors({ ...query, limit: 1 });
      const { page, lengths } = await observeReads(() => recallAnchors({ ...query, limit: 1, offset: 1 }));
      expect(names(first)).toEqual(["z-Release/42 [Ready]"]);
      expect(first).toMatchObject({ total: 294, nextOffset: 1 });
      expect(names(page)).toEqual(["a-earlier-write"]);
      expect(page).toMatchObject({ total: 294, nextOffset: 2 });
      expect(page).toEqual(await recallAnchors({ ...query, limit: 1, offset: 1, keyword: "NEEDLE " }));

      const tail = { ...query, limit: 3, offset: 2 };
      const next = await recallAnchors(tail);
      expect(names(next)).toEqual(["older-tie", "invalid-date", "before-epoch"]);
      expect(next).toMatchObject({ total: 294, nextOffset: 5 });
      expect(next).toEqual(await recallAnchors({ ...tail, keyword: "NEEDLE " }));
      const keyword = await recallAnchors({ ...query, keyword: "release/42 [ready]" });
      expect(names(keyword)).toEqual(["z-Release/42 [Ready]", "older-tie"]);
      expect(keyword).toMatchObject({ total: 2, nextOffset: null });
      const excluded = await recallAnchors({ ...query, excludeFile: newer, limit: 1 });
      expect(names(excluded)).toEqual(["older-tie"]);
      expect(excluded).toMatchObject({ total: 195, nextOffset: 1 });
      expect(lengths).not.toContain(READ_CHUNK_BYTES);
      expect(lengths.reduce((total, length) => total + length, 0)).toBeLessThan(payload / 8);
    });

    it("keeps changed records and recovers a warm page after a failed session read", async () => {
      const dir = root();
      const count = 272;
      const file = write(dir, "changing.jsonl", [header, ...bulk("saved", count)]);
      fs.utimesSync(file, 100, 100);
      const query = { sessionsDir: dir, cwd: project, limit: 1 };
      expect(names(await recallAnchors(query))).toEqual(["saved-271"]);

      const replacement = file + ".new";
      fs.writeFileSync(replacement, fs.readFileSync(file, "utf8").replaceAll("saved-271", "fresh-271"));
      fs.utimesSync(replacement, 100, 100);
      expect(fs.statSync(replacement).size).toBe(fs.statSync(file).size);
      fs.renameSync(replacement, file);
      const fresh = await recallAnchors(query);
      expect(names(fresh)).toEqual(["fresh-271"]);
      expect(fresh).toMatchObject({ total: 272, nextOffset: 1 });

      const oldest = { ...query, offset: count - 1 };
      const realRead = fs.read as (...args: unknown[]) => unknown;
      const oldestSummary = Buffer.byteLength(header + "\n") + summaryBytes / 2;
      let failed = false;
      const read = spyOn(fs, "read").mockImplementation(((...args: unknown[]) => {
        const [, , , length, position, callback] = args;
        if (!failed && typeof length === "number" && typeof position === "number" &&
            position <= oldestSummary && position + length > oldestSummary && typeof callback === "function") {
          failed = true;
          queueMicrotask(() => callback(new Error("read failed")));
          return;
        }
        return realRead(...args);
      }) as typeof fs.read);
      let page;
      try {
        page = await recallAnchors(oldest);
      } finally {
        read.mockRestore();
      }
      expect(failed).toBe(true);
      expect(names(page)).toEqual(["saved-0"]);
      expect(page).toMatchObject({ total: 272, nextOffset: null });
      expect(page).toEqual(await recallAnchors({ ...oldest, keyword: "NEEDLE " }));
    });
  });

  it("reuses one scan buffer and needs one read per small session", async () => {
    const dir = root();
    write(dir, "one.jsonl", [header, anchor("one", "2026-01-01T00:00:01.000Z")]);
    write(dir, "two.jsonl", [header, anchor("two", "2026-01-01T00:00:02.000Z")]);
    const read = spyOn(fs, "read");
    try {
      expect((await recall(dir)).anchors.map(hit => hit.data.name)).toEqual(["two", "one"]);
      const scans = read.mock.calls.filter((args: unknown[]) => args[3] === READ_CHUNK_BYTES);
      expect(scans).toHaveLength(2);
      expect(scans[0]![1]).toBe(scans[1]![1]);
    } finally {
      read.mockRestore();
    }
  });

  it("does not buffer a line that cannot hold an anchor", async () => {
    const dir = root();
    write(dir, "s.jsonl", [header, anchor("before", "2026-01-01T00:00:01.000Z"), plain(16 * 1024 * 1024), anchor("after", "2026-01-01T00:00:02.000Z")]);
    (globalThis as { Bun?: { gc: (sync: boolean) => void } }).Bun?.gc(true);
    const before = process.memoryUsage.rss();
    let peak = before;
    const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage.rss()); }, 2);
    const page = await recall(dir);
    clearInterval(timer);
    expect(page.anchors.map(a => a.data.name)).toEqual(["after", "before"]);
    expect(Math.round((Math.max(peak, process.memoryUsage.rss()) - before) / 1048576)).toBeLessThan(12);
  });

  it("returns the same anchors with CRLF, no final newline, and oversized legacy anchors", async () => {
    const lines = [header, anchor("first", "2026-01-01T00:00:01.000Z"), plain(1000), anchor("wide", "2026-01-01T00:00:03.000Z", 700_000), plain(4096), anchor("legacy", "2026-01-01T00:00:04.000Z", 2_500_000)];
    const lf = root();
    const crlf = root();
    write(lf, "s.jsonl", lines);
    write(crlf, "s.jsonl", lines, "\r\n", false);
    const expected = await recall(lf);
    expect(expected.anchors.map(a => a.data.name)).toEqual(["legacy", "wide", "first"]);
    const actual = await recall(crlf);
    const withoutFile = (page: typeof expected) => ({ ...page, anchors: page.anchors.map(({ sessionFile: _file, ...hit }) => hit) });
    expect(withoutFile(actual)).toEqual(withoutFile(expected));
    expect(actual.anchors.map(a => a.data.summary.length)).toEqual([13, 11, 12]);
  });

  it("sees every line the same way wherever a read chunk breaks, whatever ends a line", async () => {
    const one = anchor("one", "2026-01-01T00:00:01.000Z", 60);
    const two = anchor("two", "2026-01-01T00:00:02.000Z");
    const texts = [header, plain(50), one, "", plain(3), two];
    // Line endings as readline reports them: LF, CRLF, a bare CR, a lone CR at the end, and all three together.
    const shapes = [
      texts.join("\n") + "\n", texts.join("\r\n"), texts.join("\r"), texts.join("\r") + "\r",
      header + "\r\n" + plain(50) + "\r" + one + "\r\n" + two + "\r",
      [header, '"anchor"', '"smart_navigation"', one, '"context"', '"anchor"', '"anchors" "context"', two].join("\n"),
    ];
    type Seen = { start: number; end: number; candidate: boolean; text: string };
    /** Windows that overlap the previous one as the loader reads a file; a line without bytes is read back by position. */
    const scan = async (sample: Buffer, splits: number[]) => {
      const seen: Seen[] = [];
      const bounds = [0, ...splits, sample.length];
      const chunks = {
        async *[Symbol.asyncIterator]() {
          for (let index = 1; index < bounds.length; index++) {
            const start = Math.max(0, bounds[index - 1]! - SCAN_OVERLAP_BYTES);
            yield { start, bytes: sample.subarray(start, bounds[index]!) };
          }
        },
      };
      await scanSessionLines(chunks, line => {
        seen.push({ start: line.start, end: line.end, candidate: line.candidate, text: (line.bytes ?? sample.subarray(line.start, line.end)).toString("utf8") });
      });
      return seen;
    };
    /** The lines of a file by offsets: LF, CRLF and a bare CR each end one, and a last line needs no ending. */
    const linesOf = (file: Buffer) => {
      const found: Array<{ start: number; end: number; text: string }> = [];
      let start = 0;
      for (let at = 0; at < file.length;) {
        const byte = file[at];
        if (byte !== 10 && byte !== 13) {
          at++;
          continue;
        }
        found.push({ start, end: at, text: file.subarray(start, at).toString("utf8") });
        at += byte === 13 && file[at + 1] === 10 ? 2 : 1;
        start = at;
      }
      if (start < file.length) found.push({ start, end: file.length, text: file.subarray(start).toString("utf8") });
      return found;
    };
    for (const shape of shapes) {
      const sample = Buffer.from(shape);
      // Only the first line and the lines that may hold an anchor are reported.
      const expected = linesOf(sample).filter(line => line.text === header || line.text === one || line.text === two)
        .map((line, index) => ({ ...line, candidate: index > 0 }));
      const whole = await scan(sample, []);
      expect(whole).toEqual(expected);
      for (let split = 0; split <= sample.length; split++) {
        expect(await scan(sample, [split])).toEqual(whole);
        if (split < sample.length) expect(await scan(sample, [split, split + SCAN_OVERLAP_BYTES])).toEqual(whole);
      }
      expect(await scan(sample, [3, 9, 40, 61, header.length, sample.length - 1])).toEqual(whole);
    }
  });

  it("keeps anchors of a file with bare CR, CRLF and mixed line endings", async () => {
    const a = anchor("a", "2026-01-01T00:00:01.000Z");
    const b = anchor("b", "2026-01-01T00:00:02.000Z", 800_000);
    const files = [
      [header, a, plain(4096), b].join("\n"),
      [header, a, plain(4096), b].join("\r"),
      [header, a, plain(4096), b].join("\r") + "\r",
      [header, a, plain(4096), b].join("\r\n"),
      header + "\r\n" + a + "\r" + plain(4096) + "\r\n" + b + "\r",
    ];
    const pages = [];
    for (const text of files) {
      const dir = root();
      write(dir, "s.jsonl", [text]);
      const page = await recall(dir);
      expect(page.anchors.map(hit => hit.data.name)).toEqual(["b", "a"]);
      pages.push({ ...page, anchors: page.anchors.map(({ sessionFile: _file, ...hit }) => hit) });
    }
    for (const page of pages) expect(page).toEqual(pages[0]);
  });

  /** Reports every read half as long, or ends only a positioned read behind the scan, which is a line read back. */
  function shortReads(scope: "all" | "read-backs") {
    const real = fs.read as (...args: unknown[]) => unknown;
    let furthest = 0;
    let short = true;
    const spy = spyOn(fs, "read").mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number, position: number, callback: (error: NodeJS.ErrnoException | null, bytesRead: number) => void) => {
      const readBack = position < furthest;
      furthest = Math.max(furthest, position + length);
      if (short && scope === "read-backs" && readBack) {
        queueMicrotask(() => callback(null, 0));
        return;
      }
      real(fd, buffer, offset, length, position, (error: NodeJS.ErrnoException | null, bytesRead: number) => callback(error, short && scope === "all" ? Math.floor(bytesRead / 2) : bytesRead));
    }) as unknown as typeof fs.read);
    return { restore: () => { short = false; }, close: () => spy.mockRestore() };
  }

  it("finds a last line without a newline that begins inside the overlap of the final read", async () => {
    const last = anchor("last", "2026-01-01T00:00:02.000Z");
    for (const before of [5, 15, 20, 30]) {
      const dir = root();
      // Sized so the last line starts this many bytes short of the first chunk boundary.
      write(dir, "s.jsonl", [header, plain(READ_CHUNK_BYTES - before - header.length - 2 - plain(0).length), last], "\n", false);
      const names = async () => (await recall(dir)).anchors.map(a => a.data.name);
      expect(await names()).toEqual(["last"]);
      expect(await names()).toEqual(["last"]);
    }
  });

  it("does not cache a file that read shorter than its size", async () => {
    const dir = root();
    write(dir, "s.jsonl", [header, anchor("kept", "2026-01-01T00:00:01.000Z", 900_000)]);
    const reads = shortReads("all");
    try {
      const names = async () => (await recall(dir)).anchors.map(a => a.data.name);
      expect(await names()).toEqual([]);
      reads.restore();
      expect(await names()).toEqual(["kept"]);
      expect(await names()).toEqual(["kept"]);
    } finally {
      reads.close();
    }
  });

  it("does not cache a file whose line came back short", async () => {
    const dir = root();
    write(dir, "s.jsonl", [header, anchor("kept", "2026-01-01T00:00:01.000Z", 800_000)]);
    const reads = shortReads("read-backs");
    try {
      const names = async () => (await recall(dir)).anchors.map(a => a.data.name);
      expect(await names()).toEqual([]);
      reads.restore();
      expect(await names()).toEqual(["kept"]);
      expect(await names()).toEqual(["kept"]);
    } finally {
      reads.close();
    }
  });

  it("stops at a header that cannot be read back, so later entries are not anchors of an unknown session", async () => {
    const dir = root();
    // A header longer than one chunk is the first line that needs a read back.
    write(dir, "s.jsonl", [JSON.stringify({ ...JSON.parse(header), pad: "p".repeat(READ_CHUNK_BYTES + 1) }), anchor("after", "2026-01-01T00:00:01.000Z")]);
    const reads = shortReads("read-backs");
    try {
      const names = async () => (await recall(dir)).anchors.map(a => a.data.name);
      expect(await names()).toEqual([]);
      reads.restore();
      expect(await names()).toEqual(["after"]);
    } finally {
      reads.close();
    }
  });

  it("does not decode a line that was read back after cancellation", async () => {
    const dir = root();
    write(dir, "s.jsonl", [header, anchor("wide", "2026-01-01T00:00:01.000Z", 800_000)]);
    const midway = new AbortController();
    const realRead = fs.read as (...args: unknown[]) => unknown;
    const realParse = JSON.parse;
    let furthest = 0;
    let decodedAfterAbort = 0;
    // Cancels from the callback of the read that brings the 800 KB line back.
    const read = spyOn(fs, "read").mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number, position: number, callback: (error: NodeJS.ErrnoException | null, bytesRead: number) => void) => {
      const readBack = position < furthest;
      furthest = Math.max(furthest, position + length);
      realRead(fd, buffer, offset, length, position, (error: NodeJS.ErrnoException | null, bytesRead: number) => {
        if (readBack) midway.abort();
        callback(error, bytesRead);
      });
    }) as unknown as typeof fs.read);
    const parse = spyOn(JSON, "parse").mockImplementation(((text: string) => {
      if (midway.signal.aborted && text.length > 100_000) decodedAfterAbort++;
      return realParse(text);
    }) as typeof JSON.parse);
    try {
      await expect(recallAnchors({ sessionsDir: dir, cwd: project, scope: "all", signal: midway.signal })).rejects.toMatchObject({ name: "AbortError" });
      expect(decodedAfterAbort).toBe(0);
    } finally {
      parse.mockRestore();
      read.mockRestore();
    }
  });});
