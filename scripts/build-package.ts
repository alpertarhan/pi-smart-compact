#!/usr/bin/env bun
/**
 * Build one publishable package: `bun run scripts/build-package.ts <root|session|memory>`.
 * root writes to ./dist; session and memory write to packages/<name>/dist.
 */
import { Glob } from "bun";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { workerBuildArgs } from "./release-audit-lib.ts";

const EXTERNALS = ["--external", "@earendil-works/*", "--external", "typebox"];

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
    externals: EXTERNALS,
    worker: false,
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
const target = TARGETS[name];
if (!target) {
  console.error("usage: build-package.ts <" + Object.keys(TARGETS).join("|") + ">");
  process.exit(2);
}
const root = resolve(import.meta.dir, "..");
const dist = target.dir === "." ? "./dist" : "./" + target.dir + "/dist";
const distDir = resolve(root, dist);
const tsc = ["bun", "x", "--no-install", "tsc"];

const steps: string[][] = [
  [
    "bun", "build", ...target.entries, "--outdir", dist, "--target", "bun", "--minify", ...target.externals,
  ],
];
if (target.worker) {
  steps.push(["bun", "build", ...workerBuildArgs(dist + "/mnemopi-worker.js")]);
}
steps.push(
  [...tsc, "-p", target.tsconfig, "--emitDeclarationOnly", "--outDir", dist, "--declarationMap", "false"],
  ["bun", "run", "scripts/rewrite-dts-specifiers.ts", dist],
);

for (const entry of target.entries) {
  if (!existsSync(resolve(root, entry))) {
    console.error("build-package: missing entry " + entry);
    process.exit(1);
  }
}
const { rmSync, mkdirSync, cpSync } = await import("node:fs");
rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });
for (const path of target.copy ?? []) {
  rmSync(resolve(root, target.dir, path), { recursive: true, force: true });
  cpSync(resolve(root, path), resolve(root, target.dir, path), { recursive: true });
}
for (const step of steps) {
  const proc = Bun.spawnSync(step, { cwd: root, stdout: "inherit", stderr: "inherit" });
  if (proc.exitCode !== 0) process.exit(proc.exitCode ?? 1);
}

// Resolve the emitted declarations, not the source graph: runtime imports are not necessarily part of the public types.
const manifest = await Bun.file(resolve(root, target.dir, "package.json")).json() as {
  types: string;
  exports: Record<string, { types: string }>;
};
const declarations = [...new Glob("**/*.d.ts").scanSync(distDir)].map(file => resolve(distDir, file));
const typeEntries = [...new Set([manifest.types, ...Object.values(manifest.exports).map(entry => entry.types)])].map(path => {
  const file = path && resolve(root, target.dir, path);
  if (!file || !declarations.includes(file)) throw new Error("build-package: no emitted declaration for " + path);
  return file;
});
const listed = Bun.spawnSync(
  [...tsc, "--ignoreConfig", "--listFilesOnly", "--module", "ESNext", "--moduleResolution", "Bundler", ...typeEntries],
  { cwd: root, stderr: "inherit" },
);
const files = listed.stdout.toString();
if (listed.exitCode !== 0) {
  console.error(files.trim());
  process.exit(listed.exitCode ?? 1);
}
const reachable = new Set(files.trimEnd().split(/\r?\n/).map(file => resolve(root, file)));
if (typeEntries.some(file => !reachable.has(file))) throw new Error("build-package: TypeScript did not list all declaration entries");
for (const file of declarations) {
  if (!reachable.has(file)) rmSync(file);
}
