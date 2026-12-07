import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { Glob } from "bun";

const root = resolve(import.meta.dir, "..");
const SPECIFIER = /(?:from|import)\s*\(?\s*["'](\.[^"']*)["']/g;

/** Every relative import under the given directories as { file, spec, target }, all repo-relative. */
function relativeImports(dirs: string[]): { file: string; spec: string; target: string }[] {
  const found: { file: string; spec: string; target: string }[] = [];
  for (const dir of dirs) {
    for (const file of new Glob("**/*.ts").scanSync({ cwd: join(root, dir), absolute: true })) {
      for (const [, spec = ""] of readFileSync(file, "utf8").matchAll(SPECIFIER)) {
        found.push({ file: relative(root, file), spec, target: relative(root, resolve(dirname(file), spec)) });
      }
    }
  }
  return found;
}

const hasIndex = (pkg: string) => existsSync(join(root, "packages", pkg, "src/index.ts"));
const packageOf = (target: string) => /^packages\/([^/]+)\//.exec(target)?.[1];
const isIndex = (pkg: string, target: string) => target === `packages/${pkg}/src/index.ts` || target === `packages/${pkg}/src/index`;

/** Relative specifiers that resolve into the root src/ tree. */
function rootSrcImports(pkg: string): string[] {
  return relativeImports([`packages/${pkg}/src`])
    .filter(({ target }) => target.startsWith("src/"))
    .map(({ file, spec }) => file + " -> " + spec);
}

/** Imports from one package into another package that has an index, other than that index. */
function deepImports(fromDirs: string[], exemptPackages: string[] = []): string[] {
  return relativeImports(fromDirs)
    .filter(({ file, target }) => {
      const pkg = packageOf(target);
      return pkg && !exemptPackages.includes(pkg) && hasIndex(pkg) && !file.startsWith(`packages/${pkg}/`) && !isIndex(pkg, target);
    })
    .map(({ file, spec }) => file + " -> " + spec);
}

describe("workspace package boundaries", () => {
  it.each(["session", "shared", "memory", "compact"])("packages/%s does not import the root src tree", pkg => {
    expect(rootSrcImports(pkg)).toEqual([]);
  });

  it("the memory package imports only itself, shared and the session index", () => {
    const outside = relativeImports(["packages/memory/src", "packages/memory/test"])
      .filter(({ target }) => !/^packages\/(memory|shared)\//.test(target) && !isIndex("session", target))
      .map(({ file, spec }) => file + " -> " + spec);
    expect(outside).toEqual([]);
  });

  it("the compact package imports only itself, shared and the session and memory indexes", () => {
    const outside = relativeImports(["packages/compact/src", "packages/compact/test"])
      .filter(({ target }) => !/^packages\/(compact|shared)\//.test(target) && !isIndex("session", target) && !isIndex("memory", target))
      .map(({ file, spec }) => file + " -> " + spec);
    expect(outside).toEqual([]);
  });

  it("packages reach another package with an index only through that index", () => {
    expect(deepImports(["packages/session/src", "packages/memory/src", "packages/shared/src", "packages/compact/src"])).toEqual([]);
  });

  // Exempts compact until the root entry composes it through registerCompact (next commit makes this strict).
  it("the root src tree reaches a package with an index only through that index", () => {
    expect(deepImports(["src"], ["compact"])).toEqual([]);
  });

  it("the root src tree imports only shared and package indexes", () => {
    const outside = relativeImports(["src"])
      .filter(({ target }) => !target.startsWith("packages/shared/") && !target.startsWith("packages/compact/")
        && !isIndex("session", target) && !isIndex("memory", target))
      .map(({ file, spec }) => file + " -> " + spec);
    expect(outside).toEqual([]);
  });
});
