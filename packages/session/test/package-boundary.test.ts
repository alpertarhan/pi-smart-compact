import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { Glob } from "bun";

const root = resolve(import.meta.dir, "../../..");
const SPECIFIER = /(?:from|import)\s*\(?\s*["'](\.[^"']*)["']/g;

/** Relative specifiers that resolve into the root src/ tree. */
function rootSrcImports(pkg: string): string[] {
  const found: string[] = [];
  for (const file of new Glob("**/*.ts").scanSync({ cwd: join(root, "packages", pkg, "src"), absolute: true })) {
    for (const [, spec] of readFileSync(file, "utf8").matchAll(SPECIFIER)) {
      const target = relative(root, resolve(dirname(file), spec ?? ""));
      if (target.startsWith("src/")) found.push(relative(root, file) + " -> " + spec);
    }
  }
  return found;
}

/** Root src/ specifiers that reach past a package's index; packages without an index (shared) are imported by module. */
function deepPackageImports(): string[] {
  const found: string[] = [];
  for (const file of new Glob("**/*.ts").scanSync({ cwd: join(root, "src"), absolute: true })) {
    for (const [, spec] of readFileSync(file, "utf8").matchAll(SPECIFIER)) {
      const target = relative(root, resolve(dirname(file), spec ?? ""));
      const pkg = /^packages\/([^/]+)\/src\//.exec(target)?.[1];
      if (pkg && existsSync(join(root, "packages", pkg, "src/index.ts")) && target !== `packages/${pkg}/src/index.ts`) {
        found.push(relative(root, file) + " -> " + spec);
      }
    }
  }
  return found;
}

describe("workspace package boundaries", () => {
  it.each(["session", "shared"])("packages/%s does not import the root src tree", pkg => {
    expect(rootSrcImports(pkg)).toEqual([]);
  });

  it("the root src tree reaches a package with an index only through that index", () => {
    expect(deepPackageImports()).toEqual([]);
  });
});
