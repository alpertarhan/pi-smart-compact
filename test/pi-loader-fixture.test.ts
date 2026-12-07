import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import { join, resolve, sep } from "node:path";
import { createEventBus, discoverAndLoadExtensions, getAgentDir } from "@earendil-works/pi-coding-agent";
import { piAgentDir } from "../packages/shared/src/infra/paths.ts";

// The real Pi loader over the built dist entries, with HOME and the agent dir in a throwaway tree.
const repo = resolve(import.meta.dir, "..");
const ENTRIES = {
  root: join(repo, "dist/index.js"),
  session: join(repo, "packages/session/dist/extension.js"),
  memory: join(repo, "packages/memory/dist/extension.js"),
} as const;
type Name = keyof typeof ENTRIES;

/** Surface -> who can provide it, and the tools/commands that surface registers. */
type Surface = { providers: readonly string[]; names: readonly string[]; /** Registered only when the standalone package wins the surface. */ standaloneNames?: readonly string[] };
const SURFACES: Record<string, Surface> = {
  compact: { providers: ["root"], names: ["smart_compact", "smart_context", "smart_tools", "smart-compact"] },
  session: { providers: ["root", "session"], names: ["smart_navigation"], standaloneNames: ["smart-session"] },
  memory: { providers: ["root", "memory"], names: ["smart_recall", "smart_save_memory"] },
};

const realHome = os.userInfo().homedir;
const saved = { HOME: process.env.HOME, agentDir: process.env.PI_CODING_AGENT_DIR };
let tmp = "";
let home = "";
let agentDir = "";
let cwd = "";

const BUILD_TIMEOUT_MS = 60_000;

beforeAll(() => {
  // Always rebuild: a dist left over from older source would let a broken registration pass.
  // build:all takes about 2 s locally but exceeds bun's 5 s default hook timeout on CI runners.
  const built = Bun.spawnSync(["bun", "run", "build:all"], { cwd: repo, stdout: "pipe", stderr: "pipe" });
  if (built.exitCode !== 0) throw new Error("build:all failed: " + built.stderr.toString());
  tmp = realpathSync(mkdtempSync(join(os.tmpdir(), "psc-loader-")));
  home = join(tmp, "home");
  agentDir = join(home, ".pi", "agent");
  cwd = join(tmp, "project");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agentDir;
}, BUILD_TIMEOUT_MS);

afterAll(() => {
  for (const [key, value] of [["HOME", saved.HOME], ["PI_CODING_AGENT_DIR", saved.agentDir]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(tmp, { recursive: true, force: true });
});

const inside = (path: string, dir: string) => path === dir || path.startsWith(dir + sep);

async function load(order: Name[]) {
  // Nothing may point at the real user tree: HOME, the agent dir and the project all live under tmp.
  // Pi and this package both resolve the agent dir from the environment set in beforeAll (os.homedir() ignores runtime HOME changes in Bun).
  expect(getAgentDir()).toBe(agentDir);
  expect(piAgentDir()).toBe(agentDir);
  expect(inside(agentDir, tmp) && !inside(agentDir, realHome)).toBe(true);
  expect(inside(cwd, tmp)).toBe(true);
  const result = await discoverAndLoadExtensions(order.map(name => ENTRIES[name]), cwd, agentDir, createEventBus());
  expect(result.errors).toEqual([]);
  expect(result.extensions.map(extension => extension.resolvedPath)).toEqual(order.map(name => ENTRIES[name]));
  return order.map((name, index) => {
    const extension = result.extensions[index]!;
    const handlers = Object.fromEntries([...extension.handlers].map(([event, list]) => [event, list.length]));
    return {
      name,
      tools: [...extension.tools.keys()],
      commands: [...extension.commands.keys()],
      renderers: [...extension.messageRenderers.keys()],
      handlers,
    };
  });
}

type Loaded = Awaited<ReturnType<typeof load>>;
const surfaceNames = (item: Loaded[number]) => [...item.tools, ...item.commands];

function totals(loaded: Loaded): Record<string, number> {
  const sum: Record<string, number> = {};
  for (const item of loaded) for (const [event, count] of Object.entries(item.handlers)) sum[event] = (sum[event] ?? 0) + count;
  return sum;
}

function expectedOwners(order: Name[]): Record<string, Name> {
  const owners: Record<string, Name> = {};
  for (const surface of Object.values(SURFACES)) {
    const winner = order.find(name => (surface.providers as readonly string[]).includes(name))!;
    for (const name of surface.names) owners[name] = winner;
    if (winner === "session") for (const name of surface.standaloneNames ?? []) owners[name] = winner;
  }
  return owners;
}

const fixture = readFileSync(join(repo, "test/fixtures/root-registration.txt"), "utf8").trimEnd().split("\n");
const fixtureNames = (kind: string) => fixture.flatMap(line => line.match(new RegExp("^pi\\." + kind + "\\(([^,)]+)"))?.[1] ?? []);
const fixtureHandlers = (): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const event of fixtureNames("on")) counts[event] = (counts[event] ?? 0) + 1;
  return counts;
};

const COMBINATIONS: Name[][] = [
  ["root"], ["session"], ["memory"],
  ["root", "session"], ["session", "root"],
  ["root", "session", "memory"], ["session", "memory", "root"], ["memory", "session", "root"],
];

describe("real Pi loader over the built extensions", () => {
  it("runs under an isolated home", () => {
    expect(inside(home, tmp)).toBe(true);
    expect(home).not.toBe(realHome);
    expect(getAgentDir()).toBe(agentDir);
    expect(piAgentDir()).toBe(agentDir);
    expect(process.env.PI_CODING_AGENT_DIR).toBe(agentDir);
  });

  it("root alone matches the root registration fixture", async () => {
    const [root] = await load(["root"]);
    expect([...root!.tools].sort()).toEqual(fixtureNames("registerTool").sort());
    expect(root!.commands).toEqual(fixtureNames("registerCommand"));
    expect([...root!.renderers].sort()).toEqual(fixtureNames("registerMessageRenderer").sort());
    expect(root!.handlers).toEqual(fixtureHandlers());
  });

  for (const order of COMBINATIONS) {
    it("loads " + order.join(" + ") + ": each tool and command once, first loaded owns the surface", async () => {
      const loaded = await load(order);
      const owners = expectedOwners(order);
      const present = new Set<string>();
      const names = loaded.flatMap(surfaceNames);
      for (const name of names) present.add(name);
      expect(names.length).toBe(present.size);
      for (const item of loaded) {
        for (const name of surfaceNames(item)) expect({ name, owner: item.name }).toEqual({ name, owner: owners[name] });
      }
      // Every surface a loaded package can provide is provided by someone.
      const wanted = Object.values(SURFACES).filter(surface => order.some(name => (surface.providers as readonly string[]).includes(name))).flatMap(surface => [...surface.names, ...(owners[surface.names[0]!] === "session" ? surface.standaloneNames ?? [] : [])]);
      expect([...present].sort()).toEqual([...wanted].sort());
      // No duplicate renderer, and handler totals equal what a single install of the same surfaces registers.
      const renderers = loaded.flatMap(item => item.renderers);
      expect(renderers.length).toBe(new Set(renderers).size);
      if (order.includes("root")) {
        expect(totals(loaded)).toEqual(fixtureHandlers());
      } else {
        const sums: Record<string, number> = {};
        for (const name of order) for (const [event, count] of Object.entries(totals(await load([name])))) sums[event] = (sums[event] ?? 0) + count;
        expect(totals(loaded)).toEqual(sums);
      }
    });
  }

  it("a reload on one bus registers the root again: invalidating the old runtime drops its claim", async () => {
    const bus = createEventBus();
    const loadRoot = async () => {
      const result = await discoverAndLoadExtensions([ENTRIES.root], cwd, agentDir, bus);
      expect(result.errors).toEqual([]);
      const [extension] = result.extensions;
      return { runtime: result.runtime, tools: [...extension!.tools.keys()].sort(), handlers: Object.fromEntries([...extension!.handlers].map(([event, list]) => [event, list.length])) };
    };
    const first = await loadRoot();
    expect(first.tools).toEqual(fixtureNames("registerTool").sort());
    // Pi's /reload calls oldRunner.invalidate(), which runs this runtime's tracked bus unsubscribers.
    first.runtime.invalidate();
    const second = await loadRoot();
    expect(second.tools).toEqual(first.tools);
    expect(second.handlers).toEqual(fixtureHandlers());
  });
});
