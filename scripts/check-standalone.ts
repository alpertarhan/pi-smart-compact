/**
 * Helpers for the standalone audits (scripts/release-audit.ts): the bundle module list of a source entry and
 * the registrations a factory makes against a recording stub host.
 */
import { resolve } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";

const root = resolve(import.meta.dir, "..");

/** Source prefixes that must not appear in a standalone bundle. */
export const FORBIDDEN_MODULES: Record<string, RegExp> = {
  root: /^packages\/(session|memory)\//,
  session: /^packages\/(compact|memory)\/|^src\//,
  memory: /^packages\/(compact|session)\/|^src\//,
};

export async function moduleList(pkg: string): Promise<string[]> {
  const result = await Bun.build({
    entrypoints: [resolve(root, pkg === "root" ? "src/index.ts" : "packages/" + pkg + "/src/extension.ts")],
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
export async function registrations(factory: (pi: unknown) => unknown, bus = createEventBus()): Promise<string[]> {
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

/** Registrations of several factories loaded in order on one host (one shared event bus). */
export async function registrationsInOrder(factories: Array<(pi: unknown) => unknown>): Promise<string[][]> {
  const bus = createEventBus();
  const runs: string[][] = [];
  for (const factory of factories) runs.push(await registrations(factory, bus));
  return runs;
}
