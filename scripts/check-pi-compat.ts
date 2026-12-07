import { cpSync, existsSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { tmpdir } from "node:os";

const version = process.argv[2] ?? "latest";
const piPackages = [
  "@earendil-works/pi-ai",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
];

if (!/^(?:latest|next|\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.test(version)) {
  throw new Error("Expected a Pi version or tag, for example: latest, next, 1.6.1");
}

const root = resolve(import.meta.dir, "..");
const workspace = mkdtempSync(join(tmpdir(), "pi-smart-compact-compat-"));
const excluded = new Set([".git", ".pi-subagents", "dist", "node_modules"]);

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

  // Pin only the isolated install. Restore the published manifest before
  // validation so package-boundary tests still exercise the published shape.
  // pi-server releases no longer follow Pi's numbers: a numeric floor keeps the repo's own pi-server pin.
  const pinned = /^\d/.test(version) ? piPackages : [...piPackages, "@earendil-works/pi-server"];
  for (const name of pinned) {
    manifest.devDependencies[name] = version;
    if (name in manifest.peerDependencies) manifest.peerDependencies[name] = version;
  }
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  try { unlinkSync(join(workspace, "bun.lock")); } catch { /* absent lock is fine */ }

  console.log("Checking Pi compatibility against " + version + " in " + workspace);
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
    const installed = await Bun.file(join(workspace, "node_modules", name, "package.json")).json() as { version: string };
    if (/^\d/.test(version) && installed.version !== version) {
      throw new Error("Requested " + name + "@" + version + " but installed " + installed.version);
    }
    console.log("  " + name + "@" + installed.version);
  }

  await run(["bun", "run", "typecheck"]);
  await run(["bun", "test"]);
  await run(["bun", "run", "build"]);
} finally {
  rmSync(workspace, { recursive: true, force: true });
}
