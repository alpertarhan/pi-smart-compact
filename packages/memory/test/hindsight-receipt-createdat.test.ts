import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listAllReceipts, upsertReceipt } from "../src/infra/hindsight-receipts.ts";
import type { HindsightReceipt } from "../src/infra/hindsight-receipts.ts";

// Spot 3 characterization: updating a receipt in place keeps the ORIGINAL
// createdAt (insertion time), it does not stamp the update time.
describe("hindsight receipt createdAt", () => {
  let file = "";
  const originalHome = process.env.HOME;
  beforeEach(() => {
    file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "receipts-")), "receipts.json");
  });
  afterEach(() => {
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
  });

  const receipt = (state: string): HindsightReceipt => ({
    key: "k1", revision: "r1", kind: "memory", title: "t",
    baseUrl: "http://127.0.0.1:9",
    bankId: "bank",
    projectId: "proj",
    documentId: "doc", operationId: "op-1",
    state: state as HindsightReceipt["state"],
    createdAt: 1_000,
    updatedAt: 2_000,
  });

  it("an update keeps the original createdAt from the first insertion", () => {
    upsertReceipt(receipt("submitted"), file);
    const first = listAllReceipts(file)[0]!;
    expect(first.createdAt).toBe(1_000);
    // A later update for the same key must not re-stamp createdAt to its own.
    upsertReceipt({ ...receipt("completed"), createdAt: 9_999, updatedAt: 8_888 }, file);
    const updated = listAllReceipts(file)[0]!;
    expect(updated.createdAt).toBe(1_000);
    expect(updated.updatedAt).toBe(8_888);
  });

  it("removes atomic-write temp files older than an hour and keeps a live writer's", () => {
    const dir = path.dirname(file);
    const stale = path.join(dir, path.basename(file) + ".tmp.123.abc");
    const fresh = path.join(dir, path.basename(file) + ".tmp.456.def");
    const other = path.join(dir, "other.json.tmp.789.aaa");
    for (const f of [stale, fresh, other]) fs.writeFileSync(f, "{}");
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    fs.utimesSync(stale, old, old);
    fs.utimesSync(other, old, old);
    upsertReceipt(receipt("submitted"), file);
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(other)).toBe(false);
  });

  it("waits out a second process holding the ledger lock briefly instead of failing the save", async () => {
    const fsPath = path.resolve(import.meta.dir, "../../shared/src/infra/fs.ts");
    const child = Bun.spawn([process.execPath, "-e",
      'import { acquireLockSync } from ' + JSON.stringify(fsPath) + ';' +
      'const release = acquireLockSync(' + JSON.stringify(file) + ');console.log("held");' +
      'Bun.sleepSync(150);release();'], { stdout: "pipe", stderr: "inherit" });
    const reader = child.stdout.getReader();
    await reader.read();
    expect(() => upsertReceipt(receipt("submitted"), file)).not.toThrow();
    await child.exited;
    expect(listAllReceipts(file)).toHaveLength(1);
  });
});
