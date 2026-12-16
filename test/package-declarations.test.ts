import { expect, it } from "bun:test";
import { Glob } from "bun";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dir, "..");

it("ships the declaration closure of every typed package entry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "psc-package-types-"));
  try {
    symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"), "junction");
    const fixtures = {
      "package.json": JSON.stringify({
        type: "module",
        types: "./dist/src/index.d.ts",
        exports: {
          ".": { types: "./dist/src/index.d.ts" },
          "./rtk": { types: "./dist/src/rtk.d.ts" },
        },
      }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          rootDir: ".", declaration: true, strict: true, skipLibCheck: true, types: [],
          module: "ESNext", moduleResolution: "Bundler", allowImportingTsExtensions: true,
        },
        include: ["src/**/*.ts"],
      }),
      "src/index.ts": `
        import { privateValue } from "./private.ts";
        export const marker: boolean = privateValue;
        export type { Public } from "./public.ts";
      `,
      "src/public.ts": 'export interface Public { value: import("./detail.ts").Detail }',
      "src/detail.ts": "export type Detail = string;",
      "src/rtk.ts": 'export type { Rtk } from "./rtk-type.ts";',
      "src/rtk-type.ts": "export type Rtk = number;",
      "src/private.ts": "export const privateValue = true;",
    };
    await Promise.all([
      ...Object.entries(fixtures).map(([file, content]) => Bun.write(join(dir, file), content)),
      ...["build-package.ts", "release-audit-lib.ts", "rewrite-dts-specifiers.ts"].map(file =>
        Bun.write(join(dir, "scripts", file), Bun.file(join(repo, "scripts", file))),
      ),
    ]);

    const build = Bun.spawnSync(["bun", "run", "scripts/build-package.ts", "root"], { cwd: dir });
    expect(build.exitCode, build.stderr.toString() + build.stdout.toString()).toBe(0);
    expect([...new Glob("*.d.ts").scanSync(join(dir, "dist", "src"))].sort()).toEqual([
      "detail.d.ts", "index.d.ts", "public.d.ts", "rtk-type.d.ts", "rtk.d.ts",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
