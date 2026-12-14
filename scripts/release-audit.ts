import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PACKAGE_SPECS, coInstallProblems, engineProblems, getNpmPackFilename, packProblems, surfaceProblems, type AuditMode } from "./release-audit-lib.ts";
import { FORBIDDEN_MODULES, moduleList, registrations } from "./check-standalone.ts";
import { OPTIONAL_COMPONENTS } from "../packages/shared/src/constants.ts";

// Usage: release-audit.ts [root|session|memory|co-install]; root is the default.
const mode = process.argv[2] ?? "root";
if (mode !== "co-install" && !(mode in PACKAGE_SPECS)) throw new Error("usage: release-audit.ts [root|session|memory|co-install]");
const spec = PACKAGE_SPECS[mode === "co-install" ? "root" : mode as AuditMode];

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspace = mkdtempSync(join(tmpdir(), "pi-smart-compact-release-"));
const home = join(workspace, "home");
mkdirSync(home, { recursive: true });

function run(command: string[], cwd = workspace, env: Record<string, string> = {}): string {
  try {
    return execFileSync(command[0], command.slice(1), {
      cwd,
      env: { ...process.env, HOME: home, BUN_INSTALL_CACHE_DIR: join(workspace, "bun-cache"), ...env },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; status?: number };
    throw new Error(command.join(" ") + " exited " + (failure.status ?? "unknown") + "\n" + (failure.stdout ?? "") + (failure.stderr ?? ""));
  }
}

// The installed package must not depend on a globally installed Bun: the
// smokes below run with a PATH that offers none, so the packed host can only
// run the Mnemopi worker on the optional bun component installed beside it.
function bunFreePath(): string {
  const kept = (process.env.PATH ?? "").split(delimiter)
    .filter(entry => entry !== "" && !existsSync(join(entry, "bun")) && !existsSync(join(entry, "bunx")));
  const PATH = kept.join(delimiter);
  const bunGone = spawnSync("bun", ["--version"], { env: { ...process.env, PATH }, encoding: "utf8" });
  const nodeKept = spawnSync("node", ["-p", "process.version"], { env: { ...process.env, PATH }, encoding: "utf8" });
  if (!((bunGone.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") || nodeKept.error) {
    throw new Error("cannot build a Bun-free PATH that still resolves node for the package-owned runtime proof");
  }
  return PATH;
}

// Platform package name mirroring the packed host's own mapping.
function bunPlatformPackage(): string {
  switch (process.platform) {
    case "darwin":
      return process.arch === "arm64" ? "bun-darwin-aarch64" : "bun-darwin-x64";
    case "linux":
      return "bun-linux-" + (process.arch === "arm64" ? "aarch64" : "x64")
        + (existsSync("/etc/alpine-release") ? "-musl" : "");
    default:
      throw new Error("release audit has no package-owned Bun mapping for " + process.platform);
  }
}


// Shared prelude of the embedded Node smokes: loads the extension and builds a host context
// whose confirm dialog records the last message it was asked.
const hostStub = (sessionId: string) => `
  const tools = new Map();
  extension({ registerTool: (tool) => tools.set(tool.name, tool), registerCommand() {}, on() {}, getActiveTools: () => [...tools.keys()], setActiveTools() {} });
  let confirmation = "";
  const ctx = {
    cwd: process.cwd(),
    hasUI: true,
    ui: { confirm: async (_title, message) => { confirmation = message; return true; } },
    sessionManager: {
      getSessionId: () => "${sessionId}",
      getSessionFile: () => process.cwd() + "/${sessionId}.jsonl",
      getBranch: () => [{ id: "branch-head" }],
    },
  };`;

// Installs the dependencies plus the host peers into the workspace, then repeats the install frozen.
function frozenInstall(name: string, dependencies: Record<string, string>, peers: string[]): void {
  for (const peer of peers) {
    // Bun >=1.4 refuses file: folder deps whose serialized path escapes the
    // workspace, so expose each peer as an in-workspace symlink (issue #52).
    const link = join(workspace, "vendor", peer);
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(join(root, "node_modules", peer), link, "dir");
    dependencies[peer] = "file:" + join("vendor", peer);
  }
  writeFileSync(join(workspace, "package.json"), JSON.stringify({ name, private: true, dependencies }, null, 2) + "\n");
  run(["bun", "install", "--ignore-scripts"]);
  run(["bun", "install", "--frozen-lockfile", "--ignore-scripts"]);
}

async function packageAudit(): Promise<void> {
  const sourceManifest = JSON.parse(readFileSync(join(root, spec.dir, "package.json"), "utf8")) as {
    name: string; version: string; type?: string; peerDependencies: Record<string, string>;
    peerDependenciesMeta?: Record<string, { optional?: boolean }>;
    optionalDependencies?: Record<string, string>;
  };
  if (sourceManifest.type !== "module") {
    throw new Error("package.json must declare type=module for the ESM artifact");
  }
  if (spec.mode === "root") {
    const constants = readFileSync(join(root, "packages/shared/src/constants.ts"), "utf8");
    if (!constants.includes(`export const VERSION = "${sourceManifest.version}";`)) {
      throw new Error("package.json and packages/shared/src/constants.ts versions differ");
    }
    const packageMajor = Number(sourceManifest.version.split(".")[0]);
    if (!Number.isSafeInteger(packageMajor) || packageMajor < 0) {
      throw new Error("package.json version has no numeric major");
    }
    const supportedMajor = `Latest \`${packageMajor}.x\``;
    const securityPolicy = readFileSync(join(root, "SECURITY.md"), "utf8");
    if (!securityPolicy.includes(supportedMajor)) {
      throw new Error("SECURITY.md must advertise supported major as " + supportedMajor);
    }
  } else if (!/^\d+\.\d+\.\d+$/.test(sourceManifest.version)) {
    throw new Error(spec.name + " version " + sourceManifest.version + " is not semver");
  }
  for (const peer of ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "@earendil-works/pi-tui", "typebox"]) {
    const required = peer === "typebox" ? "*" : ">=1.6.1";
    if (sourceManifest.peerDependencies[peer] !== required) throw new Error(peer + " must remain a host peer with range " + required);
  }
  // Opt-in components are optional peers pinned to the audited versions, never
  // optionalDependencies: Pi installs with --legacy-peer-deps, so nothing here
  // is downloaded for everyone, and Readiness hands the user the install command.
  if (sourceManifest.optionalDependencies) throw new Error("optional components must be optional peers, not optionalDependencies");
  for (const key of spec.optionalPeers) {
    const { name, version } = OPTIONAL_COMPONENTS[key as keyof typeof OPTIONAL_COMPONENTS];
    if (sourceManifest.peerDependencies[name] !== version) throw new Error(name + " must be pinned as peer " + version + " (packages/shared/src/constants.ts OPTIONAL_COMPONENTS)");
    if (sourceManifest.peerDependenciesMeta?.[name]?.optional !== true) throw new Error(name + " must be an optional peer");
  }
  for (const [key, { name }] of Object.entries(OPTIONAL_COMPONENTS)) {
    if (!spec.optionalPeers.includes(key) && sourceManifest.peerDependencies[name] !== undefined) throw new Error(spec.name + " must not declare the optional peer " + name);
  }
  // Host peers arrive through Pi's loader aliases; the smokes link them in.
  const hostPeers = Object.keys(sourceManifest.peerDependencies)
    .filter(peer => !sourceManifest.peerDependenciesMeta?.[peer]?.optional);

  const packResult: unknown = JSON.parse(run([
    "npm", "pack", "--json", "--ignore-scripts", "--pack-destination", workspace,
  ], join(root, spec.dir)));
  const filename = getNpmPackFilename(packResult);
  if (!filename) throw new Error("npm pack --json returned no filename");
  const tarball = join(workspace, filename);
  const files = run(["tar", "-tzf", tarball]).trim().split("\n");
  const problems = packProblems(spec, files);
  if (problems.length) throw new Error(problems.join("\n"));
  if (spec.mode === "root") {
    // The bundle is minified, so the audit reads string literals; extract to a file, since dist/index.js exceeds pipe buffers.
    const bundleDir = join(workspace, "bundle");
    mkdirSync(bundleDir, { recursive: true });
    run(["tar", "-xzf", tarball, "-C", bundleDir, "package/dist/index.js"]);
    const engine = engineProblems(readFileSync(join(bundleDir, "package", "dist", "index.js"), "utf8"));
    if (engine.length) throw new Error(engine.join("\n"));
  }

  const packedManifest = JSON.parse(run(["tar", "-xOf", tarball, "package/package.json"])) as typeof sourceManifest;
  if (packedManifest.name !== sourceManifest.name || packedManifest.version !== sourceManifest.version) {
    throw new Error("packed manifest identity differs from source");
  }
  if (packedManifest.type !== "module") {
    throw new Error("packed manifest lost type=module");
  }

  frozenInstall("pi-smart-compact-frozen-smoke", { [spec.name]: "file:" + tarball }, hostPeers);

  // A plain install must not pull in any optional component.
  const componentDir = (base: string, name: string) => join(base, "node_modules", ...name.split("/"));
  for (const { name } of Object.values(OPTIONAL_COMPONENTS)) {
    if (existsSync(componentDir(workspace, name))) throw new Error("plain install pulled in optional component " + name);
  }

  const isRoot = spec.mode === "root";
  const companionImport = isRoot ? 'import companion from "pi-smart-compact/rtk";\ncompanion({ on() {} } as never);' : "";
  // Every package registers exactly its own tools and commands; none carries another package's surface.
  const exactTools = 'for (const name of tools.keys()) if (!' + JSON.stringify(spec.tools) + '.includes(name)) throw new Error("unexpected tool " + name);\n'
    + 'if (JSON.stringify([...commands].sort()) !== ' + JSON.stringify(JSON.stringify([...spec.commands].sort())) + ') throw new Error("unexpected commands: " + [...commands].join(", "));';
  writeFileSync(join(workspace, "smoke.ts"), `
import extension from "${spec.name}";
${companionImport}
const tools = new Map<string, unknown>();
const commands = new Set<string>();
// Stock hosts expose every registered tool as active; the fakes below do the same.
extension({ registerTool: (tool: { name: string }) => tools.set(tool.name, tool), registerCommand: (name: string) => commands.add(name), on() {}, getActiveTools: () => [...tools.keys()], setActiveTools() {} } as never);
for (const name of ${JSON.stringify(spec.tools)}) {
  if (!tools.has(name)) throw new Error("missing tool " + name);
}
${exactTools}
console.log("installed extension smoke passed");
`);
  run(["bun", "run", "smoke.ts"]);
  await packageProofs();

  if (spec.mode === "root") {
    // Source-checkout evaluator (not packed): all four offline arms under the
    // audit's isolated HOME, no daily configuration or provider traffic.
    const taskEvalOut = join(workspace, "task-eval");
    run(["bun", "run", join(root, "scripts", "task-eval.ts"), "--out=" + taskEvalOut]);
    const taskEval = JSON.parse(readFileSync(join(taskEvalOut, "task-eval-report.json"), "utf8")) as {
      mode: string; arms: Array<{ arm: string; ok: boolean }>;
    };
    const pairedArms = ["no-compaction", "recoverable-hygiene", "block", "hybrid"];
    if (taskEval.mode !== "offline-lifecycle" || taskEval.arms.length !== pairedArms.length
      || pairedArms.some(arm => !taskEval.arms.some(result => result.arm === arm && result.ok))) {
      throw new Error("Packaged paired task evaluation failed: " + JSON.stringify(taskEval.arms));
    }

  }
  if (spec.mnemopi) {
    // Optional Mnemopi engine. Stock Pi executes this extension under Node and
    // installs it with `npm install <spec> --prefix <root> --legacy-peer-deps`
    // (package-manager.js getNpmInstallArgs), so optional peers never ride
    // along: the user runs the command Readiness shows, into Pi's install root.
    // The packed host then spawns dist/mnemopi-worker.js — resolved relative to
    // the installed dist/index.js — as a real Bun subprocess on the bun
    // component beside it, owning an isolated SQLite store under HOME.
    const mnemopiPin = OPTIONAL_COMPONENTS.mnemopi.version;
    const bunPin = OPTIONAL_COMPONENTS.bun.version;
    // Real path: Node resolves module URLs through symlinks (macOS /tmp), and the
    // command must match what the installed extension derives for itself.
    mkdirSync(join(workspace, "pi-npm"), { recursive: true });
    const piRoot = realpathSync(join(workspace, "pi-npm"));
    // Pi's ensureNpmProject skeleton; the host peers Pi aliases are file: links here.
    writeFileSync(join(piRoot, "package.json"), JSON.stringify({
      name: "pi-extensions",
      private: true,
      dependencies: Object.fromEntries(hostPeers.map(peer => [peer, "file:" + join(root, "node_modules", peer)])),
    }, null, 2) + "\n");
    const piInstall = (specs: string[]) => run(["npm", "install", ...specs, "--prefix", piRoot, "--legacy-peer-deps"], piRoot);
    piInstall([tarball]);
    for (const { name } of Object.values(OPTIONAL_COMPONENTS)) {
      if (existsSync(componentDir(piRoot, name))) throw new Error("Pi-style install pulled in optional component " + name);
    }
    // A HOME no other audit stage touches: the packaged evaluator
    // shares `home`, so a pristine tree here proves the
    // selected Mnemopi backend alone decides what ever appears under ~/.pi.
    const mnemopiHome = join(workspace, "home-mnemopi");
    mkdirSync(join(mnemopiHome, ".pi", "agent"), { recursive: true });
    const settingsPath = join(mnemopiHome, ".pi", "agent", "settings.json");
    writeFileSync(settingsPath, JSON.stringify({
      smartCompact: { memoryBackend: "mnemopi" },
    }));
    const memoryRoot = join(mnemopiHome, ".pi", "agent", "smart-compact-memory", "mnemopi");
    const extensionEntry = "./node_modules/" + spec.name + "/" + spec.entry;

    // Before the user installs anything: the failure must hand over the exact
    // command for this install root, derived from the installed layout.
    const expectedInstallCommand = "npm install " + OPTIONAL_COMPONENTS.mnemopi.name + "@" + mnemopiPin + " bun@" + bunPin + " --prefix " + piRoot + " --legacy-peer-deps";
    writeFileSync(join(piRoot, "smoke-mnemopi-command.mjs"), `
  import extension from ${JSON.stringify(extensionEntry)};
  ${hostStub("node-mnemopi-command")}
  const outcome = await tools.get("smart_save_memory").execute("save", {
    kind: "decision", title: "Missing components", content: "Violet quartz missing-components fact",
  }, new AbortController().signal, undefined, ctx);
  const evidence = outcome.content[0].text + " " + JSON.stringify(outcome.details.mnemopi);
  if (outcome.details.mnemopi.state !== "failed" || !evidence.includes(${JSON.stringify(expectedInstallCommand)})) {
    throw new Error("missing components must fail closed naming the install command for this root, got: " + evidence);
  }
  console.log("missing components fail closed with the install command for " + ${JSON.stringify(piRoot)});
  `);
    run(["node", "smoke-mnemopi-command.mjs"], piRoot, { PATH: bunFreePath(), HOME: mnemopiHome });

    // The user's command from Readiness, then a Pi update of the extension:
    // the components stay, because npm saved them to the install root.
    piInstall([OPTIONAL_COMPONENTS.mnemopi.name + "@" + mnemopiPin, "bun@" + bunPin]);
    piInstall([tarball]);
    const engine = JSON.parse(readFileSync(join(componentDir(piRoot, OPTIONAL_COMPONENTS.mnemopi.name), "package.json"), "utf8")) as { version?: string };
    if (engine.version !== mnemopiPin) {
      throw new Error("installed Mnemopi engine " + engine.version + " differs from pinned " + mnemopiPin + " after the Pi update");
    }
    const packageBunPath = [
      join(componentDir(piRoot, "bun"), "bin", "bun.exe"),
      join(piRoot, "node_modules", "@oven", bunPlatformPackage(), "bin", "bun"),
    ].find(file => {
      try {
        const stat = statSync(file);
        return stat.isFile() && stat.size > 4_096;
      } catch {
        return false;
      }
    });
    if (!packageBunPath) {
      throw new Error("the user install provided no runnable bun component (wrapper or " + bunPlatformPackage() + ")");
    }
    // The worker is its own Bun process, outside Pi's module aliases. Prove it from an install root that has the
    // engine and bun but none of the host peers, so a bare "typebox" import left in the bundle fails here.
    mkdirSync(join(workspace, "clean-peer"), { recursive: true });
    const cleanRoot = realpathSync(join(workspace, "clean-peer"));
    writeFileSync(join(cleanRoot, "package.json"), JSON.stringify({ name: "pi-extensions", private: true }) + "\n");
    run(["npm", "install", tarball, OPTIONAL_COMPONENTS.mnemopi.name + "@" + mnemopiPin, "bun@" + bunPin, "--prefix", cleanRoot, "--legacy-peer-deps"], cleanRoot);
    for (const peer of hostPeers) if (existsSync(componentDir(cleanRoot, peer))) throw new Error("clean-peer root unexpectedly provides host peer " + peer);
    const cleanWorker = join(componentDir(cleanRoot, spec.name), "dist", "mnemopi-worker.js");
    const cleanHome = join(workspace, "home-clean-peer");
    mkdirSync(cleanHome, { recursive: true });
    const workerCall = (request: object): { state: string; facts?: Array<{ memoryId: string }> } => {
      const out = spawnSync(packageBunPath, ["--no-install", cleanWorker], {
        cwd: cleanRoot, input: JSON.stringify(request), encoding: "utf8", env: { PATH: bunFreePath(), HOME: cleanHome },
      });
      if (out.status !== 0) throw new Error("packaged worker failed from the clean-peer root: " + out.stderr + out.stdout);
      return JSON.parse(out.stdout.trim().split("\n").pop()!);
    };
    const cleanTarget = { dbPath: join(cleanHome, "worker.sqlite"), projectId: "clean-peer" };
    const cleanSave = workerCall({ ...cleanTarget, operation: "save", memoryId: "m1", kind: "decision", title: "Clean peer", content: "Violet quartz clean-peer worker fact", relatedPaths: [] });
    const cleanRecall = workerCall({ ...cleanTarget, operation: "recall", query: "violet quartz", limit: 5 });
    if (cleanSave.state !== "saved" || cleanRecall.facts?.[0]?.memoryId !== "m1") {
      throw new Error("packaged worker save and recall failed from the clean-peer root: " + JSON.stringify([cleanSave, cleanRecall]));
    }
    writeFileSync(join(piRoot, "smoke-mnemopi.mjs"), `
  import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
  import { spawnSync } from "node:child_process";
  import { createServer } from "node:http";
  import path from "node:path";
  // The extension is resolved the way Pi does it: from the install root's
  // node_modules, with the components the user installed beside it.
  import extension from ${JSON.stringify(extensionEntry)};
  if (process.versions.bun !== undefined || typeof Bun !== "undefined") {
    throw new Error("Mnemopi smoke must execute under stock Node");
  }
  // PATH offers no Bun here, so the worker below can only run on the bun
  // component installed beside the extension — never on a globally installed Bun.
  const strayBun = spawnSync("bun", ["--version"], { encoding: "utf8" });
  if (!(strayBun.error && strayBun.error.code === "ENOENT")) {
    throw new Error("system Bun is reachable on PATH; the installed-component runtime proof is void");
  }
  const packageBun = ${JSON.stringify(packageBunPath)};
  const pinnedBun = ${JSON.stringify(bunPin)};
  if (!existsSync(packageBun) || statSync(packageBun).size <= 4096) {
    throw new Error("installed bun component binary is missing or a placeholder: " + packageBun);
  }
  const ownedBun = spawnSync(packageBun, ["--version"], { encoding: "utf8" });
  if (ownedBun.status !== 0 || ownedBun.stdout.trim() !== pinnedBun) {
    throw new Error("installed bun component is not " + pinnedBun + ": " + (ownedBun.stdout || ownedBun.stderr || String(ownedBun.error)));
  }
  const memoryRoot = ${JSON.stringify(memoryRoot)};
  const storeDir = path.relative(process.env.HOME, memoryRoot);
  const storePrefix = storeDir + path.sep;
  // The invariant under test is backend exclusivity inside the Pi data tree:
  // only the Mnemopi store may appear there. Bun's own transpiler cache under
  // ~/Library/Caches is runtime behavior of any Bun, lives in this throwaway
  // HOME, and is not store or engine state.
  const inPiTree = (entry) => entry === ".pi" || entry.startsWith(".pi" + path.sep);
  const inStore = (entry) => entry === storeDir || entry.startsWith(storePrefix) || storeDir.startsWith(entry + path.sep);
  const homeSnapshot = () => readdirSync(process.env.HOME, { recursive: true }).sort();
  let modelRequests = 0;
  const tripwire = createServer((request, response) => {
    modelRequests++;
    response.writeHead(503).end("unexpected model request");
  });
  const { promise: listening, resolve: started } = Promise.withResolvers();
  tripwire.listen(0, "127.0.0.1", started);
  await listening;
  const base = "http://127.0.0.1:" + tripwire.address().port + "/";
  process.env.MNEMOPI_EMBEDDINGS_VIA_API = "true";
  process.env.MNEMOPI_EMBEDDING_MODEL = "text-embedding-3-small";
  process.env.MNEMOPI_EMBEDDING_API_URL = base;
  process.env.MNEMOPI_EMBEDDING_API_KEY = "synthetic-unused-key";
  process.env.MNEMOPI_LLM_ENABLED = "true";
  process.env.MNEMOPI_LLM_BASE_URL = base;
  process.env.MNEMOPI_LLM_API_KEY = "synthetic-unused-key";
  process.env.MNEMOPI_LLM_MODEL = "synthetic-unused-model";
  ${hostStub("node-mnemopi-smoke")}
  const FACT = "Violet quartz boundaries guard the packed-artifact mnemopi smoke";
  const signal = new AbortController().signal;
  const saveTool = tools.get("smart_save_memory");
  const recallTool = tools.get("smart_recall");
  const homeBefore = new Set(homeSnapshot());
  const saved = await saveTool.execute("save", {
    kind: "decision", title: "Node mnemopi smoke", content: FACT,
  }, signal, undefined, ctx);
  if (saved.details.mnemopi.state !== "saved" || saved.details.mnemopi.existing) {
    throw new Error("Mnemopi save failed under Node: " + saved.content[0].text);
  }
  const dbPath = saved.details.mnemopi.dbPath;
  if (!dbPath.startsWith(memoryRoot)) {
    throw new Error("Mnemopi database escaped the isolated HOME store: " + dbPath);
  }
  if (!confirmation.includes(dbPath)) {
    throw new Error("host confirmation did not name the Mnemopi database");
  }
  if (readFileSync(dbPath).subarray(0, 15).toString() !== "SQLite format 3") {
    throw new Error("Mnemopi store is not a real SQLite database: " + dbPath);
  }
  if ((statSync(dbPath).mode & 0o777) !== 0o600) {
    throw new Error("Mnemopi store is not private (0600): " + dbPath);
  }
  const recalled = await recallTool.execute("recall", { query: "violet quartz" }, signal, undefined, ctx);
  const facts = recalled.details.mnemopi.facts;
  if (facts.length !== 1 || facts[0].id !== saved.details.mnemopi.id || !facts[0].content.includes(FACT)) {
    throw new Error("Mnemopi recall failed under Node: " + recalled.content[0].text);
  }
  const resolved = await saveTool.execute("resolve", {
    status: "resolved", ref: saved.details.ref,
  }, signal, undefined, ctx);
  if (resolved.details.mnemopi.closed !== true) {
    throw new Error("Mnemopi resolve failed under Node: " + resolved.content[0].text);
  }
  const afterResolve = await recallTool.execute("recall", { query: "violet quartz" }, signal, undefined, ctx);
  if (afterResolve.details.mnemopi.facts.length !== 0) {
    throw new Error("resolved Mnemopi fact is still recallable under Node");
  }
  const strayFiles = homeSnapshot().filter(entry => !homeBefore.has(entry) && inPiTree(entry) && !inStore(entry));
  if (strayFiles.length) {
    throw new Error("Mnemopi run wrote outside its store; the unselected local engine/graph must not start: " + strayFiles.join(", "));
  }
  const { promise: tripwireClosed, resolve: tripwireStopped } = Promise.withResolvers();
  tripwire.close(tripwireStopped);
  await tripwireClosed;
  if (modelRequests !== 0) {
    throw new Error("Mnemopi made " + modelRequests + " model/network request(s); the engine must stay offline");
  }
  if (existsSync(path.join(process.env.HOME, ".omp", "cache", "fastembed-runtime"))) {
    throw new Error("Mnemopi downloaded an embedding runtime into HOME");
  }
  console.log("installed Node Mnemopi smoke passed on the user-installed bun component " + pinnedBun + " with no Bun on PATH: " + dbPath);
  `);
    run(["node", "smoke-mnemopi.mjs"], piRoot, { PATH: bunFreePath(), HOME: mnemopiHome });

    // Negative path: with the optional engine unresolvable the worker dies on
    // import, so the host must fail closed BEFORE sending any memory request —
    // FAILED, never UNKNOWN — and no store may appear. This runs from a separate
    // temp tree that offers the host peers but no component anywhere the worker
    // could resolve (the Pi-style root above now has them).
    const missingWorkspace = mkdtempSync(join(tmpdir(), "pi-smart-compact-mnemopi-missing-"));
    try {
      mkdirSync(join(missingWorkspace, "node_modules"), { recursive: true });
      run(["tar", "-xzf", tarball, "-C", missingWorkspace]);
      for (const peer of hostPeers) {
        const link = join(missingWorkspace, "node_modules", peer);
        mkdirSync(dirname(link), { recursive: true });
        symlinkSync(join(root, "node_modules", peer), link, "dir");
      }
      writeFileSync(join(missingWorkspace, "smoke-mnemopi-missing.mjs"), `
  import assert from "node:assert/strict";
  import { readdirSync } from "node:fs";
  import extension from "./package/${spec.entry}";
  ${hostStub("node-mnemopi-missing")}
  const storeRoot = ${JSON.stringify(memoryRoot)};
  const before = readdirSync(storeRoot, { recursive: true }).sort();
  const outcome = await tools.get("smart_save_memory").execute("save", {
    kind: "decision", title: "Missing engine", content: "Violet quartz missing-engine fact",
  }, new AbortController().signal, undefined, ctx);
  const mnemopi = outcome.details.mnemopi;
  if (mnemopi.state !== "failed") {
    throw new Error("missing engine must fail closed, got " + mnemopi.state + ": " + outcome.content[0].text);
  }
  assert.deepEqual(readdirSync(storeRoot, { recursive: true }).sort(), before, "missing engine created memory files or locks");
  console.log("missing engine fails closed without memory filesystem changes");
  `);
      const missingCwd = join(missingWorkspace, "missing-cwd");
      mkdirSync(missingCwd, { recursive: true });
      run(["node", join(missingWorkspace, "smoke-mnemopi-missing.mjs")], missingCwd, { HOME: mnemopiHome });

      // Missing runtime, not engine: no bun component anywhere in this tree
      // and no Bun on PATH, so the spawn itself must fail closed naming the
      // component's install command and touch nothing.
      writeFileSync(join(missingWorkspace, "smoke-mnemopi-no-bun.mjs"), `
  import { spawnSync } from "node:child_process";
  import { readdirSync } from "node:fs";
  import extension from "./package/${spec.entry}";
  const strayBun = spawnSync("bun", ["--version"], { encoding: "utf8" });
  if (!(strayBun.error && strayBun.error.code === "ENOENT")) {
    throw new Error("missing-Bun negative must run without any Bun on PATH");
  }
  ${hostStub("node-mnemopi-no-bun")}
  const storeRoot = ${JSON.stringify(memoryRoot)};
  const before = readdirSync(storeRoot, { recursive: true }).sort();
  const outcome = await tools.get("smart_save_memory").execute("save", {
    kind: "decision", title: "Missing Bun", content: "Violet quartz missing-bun fact",
  }, new AbortController().signal, undefined, ctx);
  const mnemopi = outcome.details.mnemopi;
  const evidence = outcome.content[0].text + " " + JSON.stringify(mnemopi);
  if (mnemopi.state !== "failed" || !/npm install @oh-my-pi\\/pi-mnemopi@\\S+ bun@\\S+ --prefix \\S+ --legacy-peer-deps/.test(evidence)) {
    throw new Error("missing Bun must fail closed naming the bun component's install command, got " + mnemopi.state + ": " + outcome.content[0].text);
  }
  if (readdirSync(storeRoot, { recursive: true }).sort().join("\\n") !== before.join("\\n")) {
    throw new Error("missing-Bun failure created memory files or locks");
  }
  console.log("missing bun component fails closed with its install command");
  `);
      run(["node", join(missingWorkspace, "smoke-mnemopi-no-bun.mjs")], missingCwd, { PATH: bunFreePath(), HOME: mnemopiHome });
    } finally {
      rmSync(missingWorkspace, { recursive: true, force: true });
    }
    rmSync(settingsPath);
  }

  if (spec.mode !== "root") {
    console.log("Release artifact audit passed: " + sourceManifest.name + "@" + sourceManifest.version + " (" + files.length + " packed files, exact allowed list; frozen install registers exactly " + spec.tools.join(", ") + (spec.mode === "session" ? " and /smart-session" : "") + "; dist registrations equal source and are exactly the package's own surface" +
      (spec.mnemopi ? "; Node Mnemopi worker on the user-installed bun " + OPTIONAL_COMPONENTS.bun.version + " component with no Bun on PATH, install-command, missing-engine and missing-Bun negatives verified" : "") + ")");
    return;
  }

  console.log("Release artifact audit passed: " + sourceManifest.name + "@" + sourceManifest.version +
    " (" + files.length + " packed files, runtime-only dist without Mnemopi worker or optional peers; frozen install registers only " + spec.tools.join(", ") + " and /smart-compact; no session or memory module in the bundle; source eval CLIs)");
}

// Proofs on the installed package: bundle modules, registrations equal to the source entry, and exactly the package's own surface.
async function packageProofs(): Promise<void> {
  const forbiddenModules = FORBIDDEN_MODULES[spec.mode];
  if (forbiddenModules) {
    const bad = (await moduleList(spec.mode)).filter(path => forbiddenModules.test(path));
    if (bad.length) throw new Error("forbidden modules in the " + spec.mode + " bundle: " + bad.join(", "));
  }
  writeRegistrationScript();
  const [installed] = JSON.parse(run(["bun", "run", "reg.ts", spec.name])) as string[][];
  const source = await registrations((await import(resolve(root, spec.dir, spec.mode === "root" ? "src/index.ts" : "src/extension.ts"))).default);
  if (JSON.stringify(installed) !== JSON.stringify(source)) throw new Error("installed registrations differ from source:\n" + installed.join("\n") + "\n---\n" + source.join("\n"));
  const problems = surfaceProblems(spec.mode, installed);
  if (problems.length) throw new Error(problems.join("\n"));
  if (spec.mode === "session") {
    const surface = installed.filter(call => /^pi\.register(Tool|Command)\(/.test(call));
    const expected = ["pi.registerTool(smart_navigation)", "pi.registerCommand(smart-session,object)"];
    if (JSON.stringify(surface) !== JSON.stringify(expected)) throw new Error("pi-smart-session must register exactly smart_navigation then /smart-session, got: " + surface.join(", "));
  }
}

// Registrations of the named installed packages, loaded in that order on one host with a shared event bus.
function writeRegistrationScript(): void {
  writeFileSync(join(workspace, "reg.ts"), `
import { registrationsInOrder } from ${JSON.stringify(join(root, "scripts", "check-standalone.ts"))};
const factories = await Promise.all(process.argv.slice(2).map(async name => (await import(name)).default));
console.log(JSON.stringify(await registrationsInOrder(factories)));
`);
}

async function coInstallAudit(): Promise<void> {
  const specs = Object.values(PACKAGE_SPECS);
  const rootManifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    peerDependencies: Record<string, string>; peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  };
  const dependencies: Record<string, string> = {};
  for (const item of specs) {
    const filename = getNpmPackFilename(JSON.parse(run(["npm", "pack", "--json", "--ignore-scripts", "--pack-destination", workspace], join(root, item.dir))));
    if (!filename) throw new Error("npm pack --json returned no filename for " + item.name);
    dependencies[item.name] = "file:" + join(workspace, filename);
  }
  frozenInstall(
    "pi-smart-compact-co-install",
    dependencies,
    Object.keys(rootManifest.peerDependencies).filter(name => !rootManifest.peerDependenciesMeta?.[name]?.optional),
  );
  writeRegistrationScript();
  const load = (names: string[]) => JSON.parse(run(["bun", "run", "reg.ts", ...names])) as string[][];
  const names = specs.map(item => item.name);
  const alone = Object.fromEntries(names.map(name => [name, load([name])[0]!]));
  // Every ordered selection of two or three packages must match the solo registrations.
  const orders = (rest: string[], chosen: string[] = []): string[][] =>
    rest.flatMap(name => {
      const next = [...chosen, name];
      return [...(next.length > 1 ? [next] : []), ...orders(rest.filter(other => other !== name), next)];
    });
  const failures: string[] = [];
  for (const item of specs) failures.push(...surfaceProblems(item.mode, alone[item.name]!));
  const all = orders(names);
  for (const order of all) failures.push(...coInstallProblems(order, load(order), alone));
  if (failures.length) throw new Error("co-install problems:\n" + failures.join("\n"));
  console.log("Co-install audit passed: " + all.length + " load orders over " + names.join(", ") + "; each package registers exactly its own surface, every tool, command and renderer once, and event handler totals add up to the single installs");
}

try {
  if (mode === "co-install") await coInstallAudit();
  else await packageAudit();
} finally {
  rmSync(workspace, { recursive: true, force: true });
}
