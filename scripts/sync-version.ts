#!/usr/bin/env bun
/**
 * Sync the VERSION literal in `packages/shared/src/constants.ts` with `package.json`, the single
 * source of truth. Runs as the `build` prebuild hook. It rewrites only that line and checks the
 * other manifests without rewriting them; pure logic lives in `sync-version-lib.ts`.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { invalidManifestVersions, rewriteVersionLiteral } from "./sync-version-lib.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const constantsPath = resolve(root, "packages/shared/src/constants.ts");

// Only the root version is embedded; the other manifests are checked, never rewritten.
const manifests: Record<string, unknown> = {};
for (const p of [
 "package.json",
 "packages/session/package.json",
 "packages/memory/package.json",
 "packages/compact/package.json",
]) {
 try {
  manifests[p] = JSON.parse(readFileSync(resolve(root, p), "utf-8"));
 } catch (error) {
  console.error("sync-version: " + p + " is not valid JSON: " + (error instanceof Error ? error.message : String(error)));
  process.exit(1);
 }
}
const invalid = invalidManifestVersions(manifests);
if (invalid.length) {
 console.error("sync-version: missing or non-semver version in " + invalid.join(", "));
 process.exit(1);
}
const version = (manifests["package.json"] as { version: string }).version;

const src = readFileSync(constantsPath, "utf-8");
const { found, changed, result } = rewriteVersionLiteral(src, version);

if (!found) {
 console.error(
  'sync-version: could not locate the `export const VERSION = "...";` line in packages/shared/src/constants.ts',
 );
 process.exit(1);
}

if (changed) {
 writeFileSync(constantsPath, result);
 console.log(`sync-version: updated packages/shared/src/constants.ts to ${version}`);
} else {
 console.log(`sync-version: already in sync at ${version}`);
}
