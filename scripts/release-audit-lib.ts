export function getNpmPackFilename(result: unknown): string | null {
  const entries = Array.isArray(result)
    ? result
    : result && typeof result === "object" ? Object.values(result) : [];
  const filename = entries.find(entry => entry && typeof entry === "object" && typeof (entry as { filename?: unknown }).filename === "string");
  return filename ? (filename as { filename: string }).filename : null;
}

export const WORKER_SRC = "./packages/memory/src/app/mnemopi-worker.ts";

/** `bun build` arguments for the Mnemopi worker. It runs as its own Bun process outside Pi's module aliases, so only the engine stays external and TypeBox is bundled. */
export function workerBuildArgs(outfile: string): string[] {
  return [WORKER_SRC, "--outfile", outfile, "--target", "bun", "--minify", "--external", "@oh-my-pi/pi-mnemopi"];
}

export type AuditMode = "root" | "session" | "memory";

export interface PackageSpec {
  mode: AuditMode;
  /** Package directory relative to the repository root. */
  dir: string;
  name: string;
  /** Extension entry inside the package, which Pi loads. */
  entry: string;
  required: string[];
  /** The exact set of packed dist/*.js files. */
  runtimeJs: string[];
  /** Standalone packs list every allowed file; the root pack keeps its required list and forbidden rules only. */
  allowed?: RegExp[];
  /** Tools the installed entry must register at load. */
  tools: string[];
  /** The exact commands the package registers. */
  commands: string[];
  /** OPTIONAL_COMPONENTS keys this package declares as pinned optional peers. */
  optionalPeers: string[];
  mnemopi: boolean;
}

const docs = ["package/README.md", "package/LICENSE", "package/CHANGELOG.md"];

export const PACKAGE_SPECS: Record<AuditMode, PackageSpec> = {
  root: {
    mode: "root", dir: ".", name: "pi-smart-compact", entry: "dist/index.js",
    required: [
      "package/package.json", "package/dist/index.js", "package/dist/src/index.d.ts",
      "package/dist/rtk.js", "package/dist/src/rtk.d.ts",
      "package/README.md", "package/CHANGELOG.md",
      "package/LICENSE", "package/SECURITY.md", "package/SUPPORT.md",
      "package/assets/skills/context-management/SKILL.md",
    ],
    runtimeJs: ["package/dist/index.js", "package/dist/rtk.js"],
    tools: ["smart_compact", "smart_context", "smart_tools"],
    commands: ["smart-compact"],
    optionalPeers: [],
    mnemopi: false,
  },
  session: {
    mode: "session", dir: "packages/session", name: "pi-smart-session", entry: "dist/extension.js",
    required: ["package/package.json", "package/dist/extension.js", "package/assets/skills/context-management/SKILL.md", ...docs],
    runtimeJs: ["package/dist/extension.js"],
    allowed: [
      /^package\/(package\.json|dist\/extension\.js|README\.md|LICENSE|CHANGELOG\.md|assets\/skills\/context-management\/SKILL\.md)$/,
      /^package\/dist\/packages\/(session|shared)\/src\/.*\.d\.ts$/,
    ],
    tools: ["smart_navigation"],
    commands: ["smart-session"],
    optionalPeers: [],
    mnemopi: false,
  },
  memory: {
    mode: "memory", dir: "packages/memory", name: "pi-smart-memory", entry: "dist/extension.js",
    required: ["package/package.json", "package/dist/extension.js", "package/dist/mnemopi-worker.js", ...docs],
    runtimeJs: ["package/dist/extension.js", "package/dist/mnemopi-worker.js"],
    allowed: [
      /^package\/(package\.json|dist\/extension\.js|dist\/mnemopi-worker\.js|README\.md|LICENSE|CHANGELOG\.md)$/,
      /^package\/dist\/packages\/(memory|session|shared)\/src\/.*\.d\.ts$/,
    ],
    tools: ["smart_recall", "smart_save_memory"],
    commands: [],
    optionalPeers: ["mnemopi", "bun"],
    mnemopi: true,
  },
};

/** Problems in a packed file list: missing files, unexpected dist JavaScript, forbidden or unlisted files. */
export function packProblems(spec: PackageSpec, files: string[]): string[] {
  const problems: string[] = [];
  for (const file of spec.required) if (!files.includes(file)) problems.push("packed artifact missing " + file);
  // Only the runtime ships: any other bundled JavaScript (e.g. a second runtime copy) is a regression.
  const packedJs = files.filter(file => file.startsWith("package/dist/") && file.endsWith(".js")).sort();
  if (packedJs.join("\n") !== [...spec.runtimeJs].sort().join("\n")) {
    problems.push("packed dist JavaScript must be exactly " + spec.runtimeJs.join(", ") + "; got " + packedJs.join(", "));
  }
  // Repository documentation (docs/, reports, findings) is never shipped; README links resolve through the repository URL.
  const forbidden = files.filter(file =>
    file.startsWith("package/src/") || file.startsWith("package/packages/") || file.startsWith("package/test/") || file.includes("node_modules")
    || file.startsWith("package/docs/") || file === "package/ARCHITECTURE.md"
    || /(?:^|\/)(?:\.env|auth\.json|context-graph\.sqlite|.*\.jsonl)$/.test(file)
    || (spec.mode === "root" && file.startsWith("package/dist/") && !spec.required.includes(file)
      && !/^package\/dist\/packages\/(compact|shared)\/src\/(?:[\w-]+\/)*[\w-]+\.d\.ts$/.test(file))
    || (spec.allowed !== undefined && (/\.ts$/.test(file) && !/\.d\.ts$/.test(file) || file.startsWith("package/dist/packages/compact/"))),
  );
  if (forbidden.length) problems.push("forbidden packed files: " + forbidden.join(", "));
  if (spec.allowed) {
    const unlisted = files.filter(file => !forbidden.includes(file) && !spec.allowed!.some(pattern => pattern.test(file)));
    if (unlisted.length) problems.push("packed files outside the allowed list: " + unlisted.join(", "));
  }
  return problems;
}

/**
 * Text of the removed engine, taken from its shipped sources: the switch, the goal label and the first line of
 * each of its two prompts (analyst and merge). The two names are written in two pieces so the repository-wide
 * removed-names test, which scans scripts for them, needs no exception for this file.
 */
const REMOVED_ENGINE_TEXT: ReadonlyArray<readonly [string, string]> = [
  ["the engine switch", "SMART_COMPACT_" + "ENGINE"],
  ["the previous-goal label", "Previously tracked " + "goal: "],
  ["the analyst prompt", "You are a conversation analyst. You have deterministic extraction data and can query the raw conversation using tools."],
  ["the merge prompt", "Merge these topic summaries into ONE coherent summary."],
];

/** Problems in the packed root bundle: it must carry the block engine id and none of the removed engine's text. */
export function engineProblems(distJs: string): string[] {
  const problems: string[] = [];
  if (!/["'`]block\/1["'`]/.test(distJs)) problems.push('packed dist/index.js lacks the "block/1" engine id');
  for (const [what, text] of REMOVED_ENGINE_TEXT) {
    if (distJs.includes(text)) problems.push("packed dist/index.js still contains " + what + ": " + JSON.stringify(text));
  }
  return problems;
}

const callName = (kind: string, call: string): string | null => call.match(new RegExp("^pi\\." + kind + "\\(([^,)]+)"))?.[1] ?? null;

/** Names registered through one `pi.<kind>(name, ...)` call, in order. */
const registered = (kind: string, calls: string[]): string[] => calls.flatMap(call => callName(kind, call) ?? []);

/** Check registration, not visibility: even a hidden smart_tools must be registered for lazy mode. */
export function surfaceProblems(mode: AuditMode, calls: string[]): string[] {
  const spec = PACKAGE_SPECS[mode];
  const problems: string[] = [];
  const tools = registered("registerTool", calls);
  const commands = registered("registerCommand", calls);
  for (const tool of spec.tools) if (!tools.includes(tool)) problems.push(spec.name + " must register tool " + tool);
  for (const tool of tools) if (!spec.tools.includes(tool)) problems.push(spec.name + " must not register tool " + tool);
  for (const command of spec.commands) if (!commands.includes(command)) problems.push(spec.name + " must register command /" + command);
  for (const command of commands) if (!spec.commands.includes(command)) problems.push(spec.name + " must not register command /" + command);
  return problems;
}

/**
 * Co-install problems for packages loaded in `order` on one host. `runs` holds each extension's registration
 * calls, `alone` the calls each package makes when installed by itself. Packages own disjoint surfaces and
 * add up: each registers exactly its single-install set whatever the order, a tool, command or renderer is
 * registered once, and per event the handler total is the sum of the single installs.
 */
export function coInstallProblems(order: string[], runs: string[][], alone: Record<string, string[]>): string[] {
  const problems: string[] = [];
  const names = new Map<string, number>();
  const handlers = new Map<string, number>();
  const count = (map: Map<string, number>, key: string, by = 1) => map.set(key, (map.get(key) ?? 0) + by);
  runs.forEach((calls, index) => {
    const pkg = order[index]!;
    if (JSON.stringify([...calls].sort()) !== JSON.stringify([...(alone[pkg] ?? [])].sort())) {
      problems.push(pkg + " registered a different set than when installed alone (" + order.join(" + ") + ")");
    }
    for (const call of calls) {
      for (const kind of ["registerTool", "registerCommand", "registerMessageRenderer", "registerEntryRenderer"]) {
        const name = callName(kind, call);
        if (name) count(names, name);
      }
      const event = callName("on", call);
      if (event) count(handlers, event);
    }
  });
  for (const [name, times] of names) if (times > 1) problems.push(name + " registered " + times + " times (" + order.join(" + ") + ")");
  const expected = new Map<string, number>();
  for (const pkg of order) for (const call of alone[pkg] ?? []) {
    const event = callName("on", call);
    if (event) count(expected, event);
  }
  for (const event of new Set([...handlers.keys(), ...expected.keys()])) {
    if ((handlers.get(event) ?? 0) !== (expected.get(event) ?? 0)) {
      problems.push("event " + event + " has " + (handlers.get(event) ?? 0) + " handlers, the single installs add up to " + (expected.get(event) ?? 0) + " (" + order.join(" + ") + ")");
    }
  }
  return problems;
}
