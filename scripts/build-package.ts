#!/usr/bin/env bun
/**
 * Build one publishable package: `bun run scripts/build-package.ts <root|session|memory> [--dry-run]`.
 * root keeps the exact output of the former one-line build; session and memory write
 * to packages/<name>/dist. --dry-run prints the commands without running them.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const EXTERNALS = ["--external", "@earendil-works/*", "--external", "typebox"];
const WORKER_SRC = "./packages/memory/src/app/mnemopi-worker.ts";
const WORKER_EXTERNALS = ["--external", "@oh-my-pi/pi-mnemopi", "--external", "typebox"];

interface Target {
  dir: string;
  entries: string[];
  externals: string[];
  worker: boolean;
  tsconfig: string;
  /** Root-relative files or directories copied into the package dir (read next to dist at runtime). */
  copy?: string[];
}

const TARGETS: Record<string, Target> = {
  root: {
    dir: ".",
    entries: ["./src/index.ts", "./src/rtk.ts"],
    externals: [...EXTERNALS, "--external", "@resvg/resvg-js"],
    worker: true,
    tsconfig: "tsconfig.json",
  },
  session: {
    dir: "packages/session",
    entries: ["./packages/session/src/extension.ts"],
    externals: EXTERNALS,
    worker: false,
    tsconfig: "packages/session/tsconfig.build.json",
    copy: ["assets/skills"],
  },
  memory: {
    dir: "packages/memory",
    entries: ["./packages/memory/src/extension.ts"],
    externals: EXTERNALS,
    worker: true,
    tsconfig: "packages/memory/tsconfig.build.json",
  },
};

const name = process.argv[2] ?? "";
const dryRun = process.argv.includes("--dry-run");
const target = TARGETS[name];
if (!target) {
  console.error("usage: build-package.ts <" + Object.keys(TARGETS).join("|") + "> [--dry-run]");
  process.exit(2);
}
const root = resolve(import.meta.dir, "..");
const dist = target.dir === "." ? "./dist" : "./" + target.dir + "/dist";

const steps: string[][] = [
  [
    "bun", "build", ...target.entries, "--outdir", dist, "--target", "bun", "--minify", ...target.externals,
  ],
];
if (target.worker) {
  steps.push([
    "bun", "build", WORKER_SRC, "--outfile", dist + "/mnemopi-worker.js", "--target", "bun", "--minify", ...WORKER_EXTERNALS,
  ]);
}
steps.push(
  ["bun", "x", "tsc", "-p", target.tsconfig, "--emitDeclarationOnly", "--outDir", dist, "--declarationMap", "false"],
  ["bun", "run", "scripts/rewrite-dts-specifiers.ts", dist],
);

if (dryRun) {
  for (const step of steps) console.log(step.join(" "));
  process.exit(0);
}
for (const entry of target.entries) {
  if (!existsSync(resolve(root, entry))) {
    console.error("build-package: missing entry " + entry);
    process.exit(1);
  }
}
const { rmSync, mkdirSync, cpSync } = await import("node:fs");
rmSync(resolve(root, dist), { recursive: true, force: true });
mkdirSync(resolve(root, dist), { recursive: true });
for (const path of target.copy ?? []) {
  rmSync(resolve(root, target.dir, path), { recursive: true, force: true });
  cpSync(resolve(root, path), resolve(root, target.dir, path), { recursive: true });
}
for (const step of steps) {
  const proc = Bun.spawnSync(step, { cwd: root, stdout: "inherit", stderr: "inherit" });
  if (proc.exitCode !== 0) process.exit(proc.exitCode ?? 1);
}
