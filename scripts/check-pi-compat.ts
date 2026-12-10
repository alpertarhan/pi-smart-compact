import { cpSync, existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { tmpdir } from "node:os";

const version = process.argv[2] ?? "latest";
const piPackages = [
  "@earendil-works/pi-ai",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
];
const host = "@earendil-works/pi-coding-agent";

if (!/^(?:latest|next|\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.test(version)) {
  throw new Error("Expected a Pi version or tag, for example: latest, next, 1.6.1");
}

const root = resolve(import.meta.dir, "..");
const workspace = mkdtempSync(join(tmpdir(), "pi-smart-compact-compat-"));
const excluded = new Set([".git", ".pi-subagents", "dist", "node_modules"]);

async function installedVersion(name: string): Promise<string> {
  const pkg = await Bun.file(join(workspace, "node_modules", name, "package.json")).json() as { version: string };
  return pkg.version;
}

async function registryVersion(spec: string): Promise<string> {
  const child = Bun.spawn(["npm", "view", spec, "version"], { stdout: "pipe", stderr: "inherit" });
  const resolved = (await new Response(child.stdout).text()).trim();
  if ((await child.exited) !== 0 || !/^\d+\.\d+\.\d+/.test(resolved)) {
    throw new Error("Could not resolve " + spec + " to a version" + (resolved ? ": " + resolved : ""));
  }
  return resolved;
}

async function run(command: string[]): Promise<void> {
  const child = Bun.spawn(command, { cwd: workspace, env: Bun.env, stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  const exitCode = await child.exited;
  if (exitCode !== 0) throw new Error(command.join(" ") + " exited with " + exitCode);
}

try {
  cpSync(root, workspace, {
    recursive: true,
    filter: source => source === root || !excluded.has(basename(source)),
  });

  const manifestPath = join(workspace, "package.json");
  const manifest = JSON.parse(await Bun.file(manifestPath).text()) as {
    peerDependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  const originalManifest = JSON.stringify(manifest, null, 2) + "\n";

  // The three packages publish minutes apart, so a tag can name different versions for each of them while
  // a release is going out. pi-coding-agent pins its siblings exactly, so its version is the set a user gets.
  const target = /^\d/.test(version) ? version : await registryVersion(host + "@" + version);
  // Pin only the isolated install. Restore the published manifest before
  // validation so package-boundary tests still exercise the published shape.
  for (const name of piPackages) {
    manifest.devDependencies[name] = target;
    if (name in manifest.peerDependencies) manifest.peerDependencies[name] = target;
  }
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  try { unlinkSync(join(workspace, "bun.lock")); } catch { /* absent lock is fine */ }

  console.log("Checking Pi compatibility against " + (version === target ? version : version + " (" + target + ")") + " in " + workspace);
  // A few repository-identity tests intentionally call `git rev-parse`.
  // Initialize metadata in the isolated copy without carrying source history.
  await run(["git", "init", "-q"]);
  await run(["bun", "install", "--ignore-scripts"]);
  // The optional runtime package needs its own postinstall to replace the
  // placeholder CLI shipped in bun/bin. Run exactly that script, so the
  // isolated copy does not execute unrelated dependency lifecycle scripts.
  const bunRuntimeDir = join(workspace, "node_modules", "bun");
  if (existsSync(bunRuntimeDir)) {
    const child = Bun.spawn(["node", "install.js"], {
      cwd: bunRuntimeDir,
      env: Bun.env,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    const postinstallExit = await child.exited;
    if (postinstallExit !== 0) {
      throw new Error("node install.js in node_modules/bun exited with " + postinstallExit);
    }
  }
  writeFileSync(manifestPath, originalManifest);

  for (const name of piPackages) {
    const installed = await installedVersion(name);
    if (installed !== target) {
      throw new Error("Requested " + name + "@" + target + " but installed " + installed);
    }
    console.log("  " + name + "@" + installed);
  }
  // One copy of each: a second one nested under another package means the install mixed versions again.
  const nested = new Bun.Glob("node_modules/**/node_modules/@earendil-works/pi-{ai,coding-agent,tui}/package.json");
  for (const path of nested.scanSync({ cwd: workspace })) {
    throw new Error("Two copies of a Pi package in the install: " + path);
  }

  await run(["bun", "run", "typecheck"]);
  await run(["bun", "test"]);
  await run(["bun", "run", "build"]);
} finally {
  rmSync(workspace, { recursive: true, force: true });
}
