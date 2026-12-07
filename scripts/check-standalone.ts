#!/usr/bin/env bun
/**
 * Proofs for a standalone package: `bun run scripts/check-standalone.ts <session|memory>`.
 * 1. Bundle module list of the source entry: nothing from a package the standalone must not carry.
 * 2. The built dist entry, loaded with a recording host on a real event bus, registers exactly what
 *    the source entry registers, and every call is part of the root registration fixture.
 * Run the package build first.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createEventBus } from "@earendil-works/pi-coding-agent";

const root = resolve(import.meta.dir, "..");

/** Source prefixes that must not appear in a standalone bundle. */
export const FORBIDDEN_MODULES: Record<string, RegExp> = {
  session: /^packages\/(compact|memory)\/|^src\//,
  memory: /^packages\/compact\/|^src\/|^packages\/session\/(?!src\/index\.ts$)/,
};

export async function moduleList(pkg: string): Promise<string[]> {
  const result = await Bun.build({
    entrypoints: [resolve(root, "packages", pkg, "src/extension.ts")],
    target: "bun",
    external: ["@earendil-works/*", "typebox", "@oh-my-pi/pi-mnemopi"],
    metafile: true,
  });
  if (!result.success) throw new Error("bundle failed for " + pkg);
  return Object.keys(result.metafile!.inputs).filter(path => !path.includes("node_modules")).sort();
}

const label = (arg: unknown): string =>
  typeof arg === "string" ? arg : arg && typeof arg === "object" && typeof (arg as { name?: unknown }).name === "string" ? (arg as { name: string }).name : typeof arg;

/** Registrations a factory makes against a stub host (pi.events is the real bus, get* calls are not recorded). */
export async function registrations(factory: (pi: unknown) => unknown): Promise<string[]> {
  const bus = createEventBus();
  const calls: string[] = [];
  const make = (path: string): any => new Proxy(function () {}, {
    get: (_t, key) => key === "then" ? undefined : path === "pi" && key === "events" ? bus : make(path + "." + String(key)),
    apply: (_t, _s, args) => {
      if (/\.get[A-Z]/.test(path)) return /getActiveTools|getCommands|getAllTools/.test(path) ? [] : undefined;
      calls.push(path + "(" + args.map(label).join(",") + ")");
    },
  });
  await factory(make("pi"));
  return calls;
}

if (import.meta.main) {
  const pkg = process.argv[2] ?? "";
  if (!(pkg in FORBIDDEN_MODULES)) throw new Error("usage: check-standalone.ts <session|memory>");
  const modules = await moduleList(pkg);
  const bad = modules.filter(path => FORBIDDEN_MODULES[pkg]!.test(path));
  if (bad.length) throw new Error("forbidden modules in the " + pkg + " bundle: " + bad.join(", "));
  console.log(modules.join("\n"));

  const dist = await registrations((await import(pathToFileURL(resolve(root, "packages", pkg, "dist/extension.js")).href)).default);
  const source = await registrations((await import(resolve(root, "packages", pkg, "src/extension.ts"))).default);
  if (JSON.stringify(dist) !== JSON.stringify(source)) throw new Error("dist registrations differ from source:\n" + dist.join("\n") + "\n---\n" + source.join("\n"));
  const fixture = readFileSync(resolve(root, "test/fixtures/root-registration.txt"), "utf8").trimEnd().split("\n");
  const rest = [...fixture];
  for (const call of dist) {
    const at = rest.indexOf(call);
    if (at < 0) throw new Error("not in the root registration fixture: " + call);
    rest.splice(at, 1);
  }
  console.log("\n" + pkg + " dist registers " + dist.length + " calls, all in the root fixture (" + rest.length + " root-only):\n" + dist.join("\n"));
}
