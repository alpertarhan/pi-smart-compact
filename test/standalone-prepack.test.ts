import { describe, expect, it } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "..");

// Pack a copy of the manifest with only the given files present, so the repo's gitignored build output is untouched.
function dryRunPack(pkg: "session" | "memory", present: string[]) {
  const dir = mkdtempSync(join(os.tmpdir(), "psc-prepack-"));
  try {
    cpSync(join(repo, "packages", pkg, "package.json"), join(dir, "package.json"));
    for (const file of present) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), "x");
    }
    return Bun.spawnSync(["npm", "pack", "--dry-run"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Each case packs a different file set, so runs cannot be shared; a real npm pack can exceed Bun's 5 s default on CI.
const PACK_TIMEOUT_MS = 30_000;

const SESSION = ["dist/extension.js", "assets/skills/context-management/SKILL.md"];
const MEMORY = ["dist/extension.js", "dist/mnemopi-worker.js"];

describe("standalone packages refuse to pack without their build output", () => {
  for (const [pkg, files] of [["session", SESSION], ["memory", MEMORY]] as const) {
    it(pkg + " packs when every built file exists", () => {
      expect(dryRunPack(pkg, [...files]).exitCode).toBe(0);
    }, PACK_TIMEOUT_MS);
    for (const missing of files) {
      it(pkg + " fails loudly without " + missing, () => {
        const result = dryRunPack(pkg, files.filter((f) => f !== missing));
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr.toString()).toContain(missing);
      }, PACK_TIMEOUT_MS);
    }
  }
});
