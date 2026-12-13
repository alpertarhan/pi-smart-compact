import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { writeRemediationHints, readRemediationHints, logDamageReport } from "../src/utils/damage.ts";
import { damageReportsFile, remediationHintsFile } from "../../shared/src/infra/paths.ts";

// Per-test HOME swap so remediation hint files never touch the user's real
// ~/.pi/agent/.cache (mirrors backup-prune.test.ts / fingerprint.test.ts).
let prevHome: string | undefined;
let tmp: string;
const PID = "proj-test-remediation";

beforeEach(() => {
  prevHome = process.env.HOME;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sc-rem-"));
  process.env.HOME = tmp;
});
afterEach(() => {
  process.env.HOME = prevHome;
});

describe("hints at a directory with no project id", () => {
  it("never stores or offers hints under the shared unknown id", () => {
    writeRemediationHints("unknown", ["src/a.ts"]);
    expect(fs.existsSync(remediationHintsFile("unknown"))).toBe(false);
    fs.mkdirSync(path.dirname(remediationHintsFile("unknown")), { recursive: true });
    fs.writeFileSync(remediationHintsFile("unknown"), JSON.stringify({ files: ["old.ts"], gapKinds: ["missing-goal"], gapKindsUpdatedAt: Date.now() }));
    expect(readRemediationHints("unknown")).toEqual([]);
  });
});

describe("damage log at a directory with no project id", () => {
  it("writes no report under the shared unknown id", async () => {
    logDamageReport("s", { damageScore: 5, signals: [], summary: "x", reReadFiles: [] } as never, { runId: "r" } as never, "unknown");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fs.existsSync(damageReportsFile())).toBe(false);
  });
});

describe("damage log with a project id", () => {
  it("appends one report row to damage-reports.jsonl", async () => {
    logDamageReport("s", { damageScore: 5, signals: [], summary: "x", reReadFiles: [] } as never, { runId: "r" } as never, PID);
    for (let i = 0; i < 50 && !fs.existsSync(damageReportsFile()); i++) await new Promise((resolve) => setTimeout(resolve, 20));
    const row = JSON.parse(fs.readFileSync(damageReportsFile(), "utf8").trim());
    expect(row).toMatchObject({ runId: "r", sessionId: "s", projectId: PID, damageScore: 5, summary: "x" });
  });
});

describe("remediation hints", () => {
  it("returns [] when no hints have been written", () => {
    expect(readRemediationHints(PID)).toEqual([]);
  });

  it("writeRemediationHints is a no-op for empty input (no file created)", () => {
    writeRemediationHints(PID, []);
    expect(readRemediationHints(PID)).toEqual([]);
  });

  it("round-trips a set of re-read files, deduped and trimmed", () => {
    writeRemediationHints(PID, ["src/a.ts", "src/a.ts", "  lib/b.ts  ", ""]);
    expect(readRemediationHints(PID)).toEqual(["src/a.ts", "lib/b.ts"]);
  });

  it("overwrites (does not accumulate) on a subsequent write", () => {
    writeRemediationHints(PID, ["src/a.ts", "lib/b.ts"]);
    writeRemediationHints(PID, ["src/c.ts"]);
    expect(readRemediationHints(PID)).toEqual(["src/c.ts"]);
  });

  it("expires stale file hints", () => {
    writeRemediationHints(PID, ["src/a.ts"]);
    const file = remediationHintsFile(PID);
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    data.updatedAt = Date.now() - 8 * 24 * 60 * 60 * 1000;
    fs.writeFileSync(file, JSON.stringify(data));
    expect(readRemediationHints(PID)).toEqual([]);
  });

  it("returns [] when the cache file is malformed", () => {
    fs.mkdirSync(path.join(tmp, ".pi", "agent", ".cache", "smart-compact"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, ".pi", "agent", ".cache", "smart-compact", "remediation-" + PID + ".json"),
      "{ not valid json",
    );
    expect(readRemediationHints(PID)).toEqual([]);
  });
});
