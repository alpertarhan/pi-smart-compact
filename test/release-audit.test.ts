import { describe, expect, it } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getNpmPackFilename } from "../scripts/release-audit-lib.ts";

const repo = resolve(import.meta.dir, "..");

describe("release audit npm pack compatibility", () => {
  it("accepts legacy array and npm 12 object output", () => {
    expect(getNpmPackFilename([{ filename: "legacy.tgz" }])).toBe("legacy.tgz");
    expect(getNpmPackFilename({ "pi-smart-compact": { filename: "npm12.tgz" } })).toBe("npm12.tgz");
  });

  it("rejects output without a filename", () => {
    expect(getNpmPackFilename({ "pi-smart-compact": {} })).toBeNull();
  });
});

describe("release gate suite coverage", () => {
  it("fails when listed suites are missing instead of reporting success", () => {
    const dir = mkdtempSync(join(tmpdir(), "psc-eval-gate-"));
    try {
      mkdirSync(join(dir, "test"));
      mkdirSync(join(dir, "scripts"));
      // A passing sentinel, so only the 30 absent suites can make the gate fail.
      writeFileSync(join(dir, "test/removed-names.test.ts"), 'import { test, expect } from "bun:test"; test("sentinel", () => expect(1).toBe(1));');
      copyFileSync(join(repo, "scripts/eval-gate.ts"), join(dir, "scripts/eval-gate.ts"));
      const run = Bun.spawnSync(["bun", "run", "scripts/eval-gate.ts"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      expect(run.exitCode).not.toBe(0);
      expect(run.stdout.toString()).not.toContain("release gate passed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
