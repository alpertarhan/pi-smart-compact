import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { acquireRunLock, createSessionRunLock, releaseRunLock } from "../../shared/src/app/session-run-lock.ts";

function withLeaseDir(run: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "psc-run-lock-"));
  try { run(dir); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe("SessionRunLock", () => {
  it("serializes one session and enforces capacity across lock instances", () => withLeaseDir(dir => {
    const first = createSessionRunLock(2, { leaseDir: dir });
    const second = createSessionRunLock(2, { leaseDir: dir });
    expect(first.acquire("a")).toBe(true);
    expect(second.acquire("a")).toBe(false);
    expect(second.acquire("b")).toBe(true);
    expect(first.size() + second.size()).toBe(2);
    expect(first.acquire("c")).toBe(false);
    first.release("a");
    expect(first.acquire("c")).toBe(true);
    first.value = false;
    second.value = false;
    expect(fs.readdirSync(dir)).toEqual([]);
  }));

  it("keeps one slot free from background runs, across lock instances", () => withLeaseDir(dir => {
    const a = createSessionRunLock(2, { leaseDir: dir });
    const b = createSessionRunLock(2, { leaseDir: dir });
    expect(a.acquire("fg")).toBe(true);
    expect(b.acquire("bg", true)).toBe(false);
    expect(b.acquire("fg2")).toBe(true);
    a.value = false;
    b.value = false;
    expect(b.acquire("bg", true)).toBe(true);
    expect(fs.readdirSync(dir).filter(name => name.startsWith("slot-"))).toHaveLength(1);
    expect(a.acquire("bg2", true)).toBe(false);
    expect(a.acquire("fg3")).toBe(true);
    a.value = false;
    b.value = false;
    expect(fs.readdirSync(dir)).toEqual([]);
  }));

  it("applies the background rule to a lock without a lease directory", () => {
    const lock = createSessionRunLock(2, { leaseDir: null });
    expect(lock.acquire("bg", true)).toBe(true);
    expect(lock.acquire("bg2", true)).toBe(false);
    expect(createSessionRunLock(1, { leaseDir: null }).acquire("bg", true)).toBe(false);
  });

  it("keeps a live owner's lease through a long suspend, but not past a day", () => withLeaseDir(dir => {
    const owner = createSessionRunLock(2, { leaseDir: dir });
    const other = createSessionRunLock(2, { leaseDir: dir });
    expect(owner.acquire("a")).toBe(true);
    const lease = path.join(dir, fs.readdirSync(dir).find(name => name.startsWith("session-"))!);
    const ageLease = (hours: number) => {
      const at = Date.now() - hours * 60 * 60_000;
      fs.writeFileSync(lease, JSON.stringify({ ...JSON.parse(fs.readFileSync(lease, "utf8")), createdAt: at }));
      fs.utimesSync(lease, at / 1000, at / 1000);
    };
    ageLease(8); // a night asleep: the owner (this process) still answers to its PID
    expect(other.acquire("a")).toBe(false);
    ageLease(25); // past a day the PID more likely belongs to a process that reused it
    expect(other.acquire("a")).toBe(true);
    owner.value = false;
    other.value = false;
  }));

  it("reclaims at once a lease whose PID now belongs to another process", () => withLeaseDir(dir => {
    if (!fs.existsSync("/proc/self/stat")) return; // start times come from Linux /proc
    const owner = createSessionRunLock(2, { leaseDir: dir });
    const other = createSessionRunLock(2, { leaseDir: dir });
    expect(owner.acquire("a")).toBe(true);
    const lease = path.join(dir, fs.readdirSync(dir).find(name => name.startsWith("session-"))!);
    const at = Date.now() - 8 * 60 * 60_000;
    // Same PID (alive), another start time: a reboot or wrap handed the PID to a new process.
    fs.writeFileSync(lease, JSON.stringify({ ...JSON.parse(fs.readFileSync(lease, "utf8")), createdAt: at, start: "1" }));
    fs.utimesSync(lease, at / 1000, at / 1000);
    expect(other.acquire("a")).toBe(true);
    owner.value = false;
    other.value = false;
  }));

  it("never gives one session's lock to two processes that reclaim the same stale lease", async () => {
    const hash = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 24);
    const child = path.join(import.meta.dir, "lock-contender.ts");
    for (let round = 0; round < 6; round++) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "psc-run-lock-race-"));
      try {
        const file = path.join(dir, "session-" + hash("s") + ".lock");
        const old = Date.now() - 2 * 3_600_000;
        fs.writeFileSync(file, JSON.stringify({ pid: 999999, createdAt: old, token: "dead" }) + "\n");
        fs.utimesSync(file, old / 1000, old / 1000);
        const startAt = String(Date.now() + 600);
        const outputs = await Promise.all(Array.from({ length: 8 }, async () => {
          const proc = Bun.spawn([process.execPath, child, dir, "s", startAt], { stdout: "pipe", stderr: "ignore" });
          const [text] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
          return text.trim();
        }));
        expect(outputs.filter((line) => line === "acquired").length).toBeLessThanOrEqual(1);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }
  }, 30_000);

  it("reclaims a stale lease with no recorded start time instead of locking the session out", () => withLeaseDir(dir => {
    const owner = createSessionRunLock(2, { leaseDir: dir });
    const other = createSessionRunLock(2, { leaseDir: dir });
    expect(owner.acquire("a")).toBe(true);
    const lease = path.join(dir, fs.readdirSync(dir).find(name => name.startsWith("session-"))!);
    const at = Date.now() - 2 * 60 * 60_000;
    // The shape written where start times are unavailable: live PID, no start, no heartbeat for hours.
    const { start: _start, ...record } = JSON.parse(fs.readFileSync(lease, "utf8"));
    fs.writeFileSync(lease, JSON.stringify({ ...record, createdAt: at }));
    fs.utimesSync(lease, at / 1000, at / 1000);
    expect(other.acquire("a")).toBe(true);
    owner.value = false;
    other.value = false;
  }));

  it("frees at once a lease whose owner is gone, and only on the host that wrote it", () => withLeaseDir(dir => {
    if (!fs.existsSync("/proc/sys/kernel/pid_max")) return; // a PID above the ceiling exists nowhere
    const gone = Number(fs.readFileSync("/proc/sys/kernel/pid_max", "utf8")) + 1;
    const other = createSessionRunLock(2, { leaseDir: dir });
    const write = (pid: number, host: string) => {
      const hash = createHash("sha256").update("a").digest("hex").slice(0, 24);
      fs.writeFileSync(path.join(dir, "session-" + hash + ".lock"),
        JSON.stringify({ pid, createdAt: Date.now(), token: "t", start: "1", host }) + "\n");
    };

    write(gone, os.hostname());
    expect(other.acquire("a")).toBe(true);
    other.value = false;

    // A PID that exists is alive, or was reused: either way the lease waits for the stale ceiling.
    write(process.pid, os.hostname());
    expect(other.acquire("a")).toBe(false);

    // Another host's PID says nothing here.
    write(gone, "another-host");
    expect(other.acquire("a")).toBe(false);
  }));

  it.each([0, 1])("releases all leases when opening slot %i throws", slot => withLeaseDir(dir => {
    const open = fs.openSync;
    const spy = spyOn(fs, "openSync").mockImplementation(((file: fs.PathLike, ...rest: unknown[]) => {
      if (String(file).endsWith("slot-" + slot + ".lock")) throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
      return (open as (...args: unknown[]) => number)(file, ...rest);
    }) as typeof fs.openSync);
    try {
      expect(createSessionRunLock(slot + 1, { leaseDir: dir }).acquire("a", slot === 1)).toBe(false);
    } finally { spy.mockRestore(); }
    expect(fs.readdirSync(dir)).toEqual([]);
    const next = createSessionRunLock(2, { leaseDir: dir });
    expect(next.acquire("b", true)).toBe(true);
    next.release("b");
  }));

  it("fails closed when the lease directory cannot be created", () => {
    const lock = createSessionRunLock(2, { leaseDir: "/dev/null/not-a-directory" });
    expect(lock.acquire("a")).toBe(false);
    expect(lock.size()).toBe(0);
  });

  it("keeps the legacy Cell seam working for isolated tests", () => {
    const cell = { value: false };
    expect(acquireRunLock(cell, "a")).toBe(true);
    expect(acquireRunLock(cell, "b")).toBe(false);
    releaseRunLock(cell, "a");
    expect(cell.value).toBe(false);
  });
});
