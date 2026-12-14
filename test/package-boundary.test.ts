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

/** A named or namespace import of the shared constants that reaches VERSION. */
function importsVersion(source: string): boolean {
  if (/import\s*\{[^}]*\bVERSION\b[^}]*\}\s*from\s*["'][^"']*constants(?:\.ts)?["']/.test(source)) return true;
  return [...source.matchAll(/import\s*\*\s*as\s+(\w+)\s+from\s*["'][^"']*constants(?:\.ts)?["']/g)].some(([, ns]) => new RegExp("\\b" + ns + "\\.VERSION\\b").test(source));
}

describe("workspace package boundaries", () => {
  it.each(["session", "shared", "memory", "compact"])("packages/%s does not import the root src tree", pkg => {
    expect(rootSrcImports(pkg)).toEqual([]);
  });

  it("the session package source imports only itself and shared", () => {
    const outside = relativeImports(["packages/session/src"])
      .filter(({ target }) => !/^packages\/(session|shared)\//.test(target))
      .map(({ file, spec }) => file + " -> " + spec);
    expect(outside).toEqual([]);
  });

  it("the memory package imports only itself, shared and the session index", () => {
    const outside = relativeImports(["packages/memory/src", "packages/memory/test"])
      .filter(({ target }) => !/^packages\/(memory|shared)\//.test(target) && !isIndex("session", target))
      .map(({ file, spec }) => file + " -> " + spec);
    expect(outside).toEqual([]);
  });

  it("the compact package source imports only itself and shared, type imports included", () => {
    const outside = relativeImports(["packages/compact/src"])
      .filter(({ target }) => !/^packages\/(compact|shared)\//.test(target))
      .map(({ file, spec }) => file + " -> " + spec);
    expect(outside).toEqual([]);
  });

  it("the compact package tests import only itself, shared and the session and memory indexes", () => {
    const outside = relativeImports(["packages/compact/test"])
      .filter(({ target }) => !/^packages\/(compact|shared)\//.test(target) && !isIndex("session", target) && !isIndex("memory", target))
      .map(({ file, spec }) => file + " -> " + spec);
    expect(outside).toEqual([]);
  });

  it("packages reach another package with an index only through that index", () => {
    expect(deepImports(["packages/session/src", "packages/memory/src", "packages/shared/src", "packages/compact/src"])).toEqual([]);
  });

  it("the root src tree reaches a package with an index only through that index", () => {
    expect(deepImports(["src"])).toEqual([]);
  });

  it("the root src tree imports only itself, shared and the compact index, type imports included", () => {
    const outside = relativeImports(["src"])
      .filter(({ target }) => !target.startsWith("src/") && !target.startsWith("packages/shared/") && !isIndex("compact", target))
      .map(({ file, spec }) => file + " -> " + spec);
    expect(outside).toEqual([]);
  });

  it("only the compact package imports VERSION from the shared constants", () => {
    const importers = ["src", "packages/session/src", "packages/memory/src", "packages/shared/src"].flatMap(dir =>
      [...new Glob("**/*.ts").scanSync({ cwd: join(root, dir), absolute: true })]
        .filter(file => importsVersion(readFileSync(file, "utf8")))
        .map(file => relative(root, file)),
    );
    expect(importers).toEqual([]);
  });
});
