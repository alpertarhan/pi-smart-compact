/**
 * Exclusive memory-backend policy and readonly readiness.
 *
 * Exactly one backend is selected (`memoryBackend`). Confirmed save, recall
 * and ref-resolve only ever operate the selected backend's store; every other
 * store is preserved untouched and inactive. Helpers here are shared by the
 * context tools, the effective-state report and the Mnemopi worker path so
 * the invariant cannot drift between call sites.
 */
import { execFile } from "node:child_process";
import { existsSync, accessSync, constants as fsConstants, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { CompactConfig, MemoryBackend } from "../../../shared/src/types.ts";
import type { LoadedConfig } from "../../../shared/src/utils/config.ts";
import type { MemoryRef } from "../infra/memory-ref.ts";
import { componentInstalled, installCommand } from "../../../shared/src/infra/optional-components.ts";
import { resolveHindsightTarget } from "./hindsight-memory.ts";

export interface MemoryBackendReadiness {
 backend: MemoryBackend;
 /** Selected backend only: its prerequisites are satisfiable without side effects. */
 ready: boolean;
 /**
  * Human-readable evidence naming exactly what was checked. Model,
  * credential and store checks are never claimed: presence-level checks
  * only, and only for the selected backend.
  */
 reason: string;
}

/**
 * Readonly readiness for the selected backend only. Never contacts a server,
 * never reads a key beyond the named environment variable's presence, never
 * creates or opens a store, and never probes an unselected backend (Mnemopi
 * stays unprobed unless it is the selection). Server installation is never
 * performed or implied. An existing URL and explicit bank are required;
 * a named key must be present only if configured.
 */
export async function describeMemoryBackendReadiness(
 config: Pick<
  LoadedConfig,
  | "memoryConfigError"
  | "memoryBackend"
  | "hindsightBaseUrl"
  | "hindsightBankId"
  | "hindsightApiKeyEnv"
  | "hindsightTimeoutMs"
 >,
 env: Record<string, string | undefined> = process.env,
): Promise<MemoryBackendReadiness> {
 if (config.memoryConfigError) return { backend: config.memoryBackend, ready: false, reason: config.memoryConfigError };
 switch (config.memoryBackend) {
  case "hindsight": {
   const target = resolveHindsightTarget(config, env);
   if ("ok" in target && target.ok) {
    const key = config.hindsightApiKeyEnv
     ? "key environment variable " + config.hindsightApiKeyEnv + " present"
     : "no API key configured (optional)";
    return {
     backend: "hindsight",
     ready: true,
     reason: "configuration complete (server URL, explicit bank, " + key + "); server reachability, authentication and server-side models NOT verified",
    };
   }
   const missing = "reason" in target ? target.reason : "not configured";
   return {
    backend: "hindsight",
    ready: false,
    reason: "unavailable — " + missing + ". Set hindsightBaseUrl and hindsightBankId; hindsightApiKeyEnv is optional. No local fallback exists and none is started",
   };
  }
  case "mnemopi":
   return { backend: "mnemopi", ...(await describeMnemopiRuntime()) };
 }
}

/**
 * Refuse a ref that lives in an unselected store instead of operating it:
 * the caller must switch the memory backend to the ref's own backend. Returns
 * null when the ref matches the selected backend.
 */
export function inactiveBackendRefusal(
 config: Pick<CompactConfig, "memoryBackend">,
 ref: MemoryRef,
): string | null {
 if (config.memoryBackend === ref.backend) return null;
 const store =
  ref.backend === "local"
   ? "the removed local graph"
   : ref.backend === "mnemopi"
    ? "the Mnemopi store"
    : "the Hindsight server";
 return (
  "Project memory not changed: ref " +
  ref.backend + ":" + ref.id + "@" + ref.target +
  " lives in " + store +
  ", but the selected memory backend is " + config.memoryBackend +
  ". Switch Memory store to " + ref.backend +
  " to act on it; " + store + " was not contacted and nothing changed anywhere."
 );
}

export interface BunExecutable {
 /** Absolute executable path, or "bun" so execFile's PATH search resolves it. */
 executable: string;
 source: "package" | "platform-package" | "path";
}

/** bun's postinstall placeholder in bin/ is a 450-byte script; real binaries are megabytes. */
const BUN_PLACEHOLDER_MAX_BYTES = 4_096;
const MIN_BUN_VERSION = { major: 1, minor: 3, patch: 14 };

function isExecutableFile(file: string): boolean {
 try {
  const stat = statSync(file);
  if (!stat.isFile() || stat.size <= BUN_PLACEHOLDER_MAX_BYTES) return false;
  accessSync(file, fsConstants.X_OK);
  return true;
 } catch {
  return false;
 }
}

/** Platform package names mirroring bun's own install mapping (no baseline aliases). */
function bunPlatformPackages(): Array<{ pkg: string; exe: string }> {
 const exe = "bin/bun";
 switch (process.platform) {
  case "darwin":
   return [{ pkg: process.arch === "arm64" ? "bun-darwin-aarch64" : "bun-darwin-x64", exe }];
  case "android":
   return [
    { pkg: process.arch === "arm64" ? "bun-linux-aarch64-android" : "bun-linux-x64-android", exe },
   ];
  case "freebsd":
   return [{ pkg: process.arch === "arm64" ? "bun-freebsd-aarch64" : "bun-freebsd-x64", exe }];
  case "linux": {
   const arch = process.arch === "arm64" ? "aarch64" : "x64";
   const musl = existsSync("/etc/alpine-release");
   const glibc = { pkg: "bun-linux-" + arch, exe };
   const muslPkg = { pkg: "bun-linux-" + arch + "-musl", exe };
   return musl ? [muslPkg, glibc] : [glibc, muslPkg];
  }
  default:
   return [];
 }
}

/**
 * Resolve the executable for the Bun-only Mnemopi worker: the optional bun
 * component installed beside the extension first (metadata + actual installed
 * layout, with the platform @oven package as fallback), then a supported PATH
 * Bun. Read-only filesystem checks only: no shell, no download, no
 * self-install, no network.
 */
export function resolveBunExecutable(parentUrl: string = import.meta.url): BunExecutable | null {
 const require = createRequire(parentUrl);
 try {
  const manifestFile = require.resolve("bun/package.json");
  const manifest: unknown = JSON.parse(readFileSync(manifestFile, "utf8"));
  const bin = manifest && typeof manifest === "object" && "bin" in manifest
   ? (manifest as { bin: unknown }).bin
   : null;
  const entry = typeof bin === "object" && bin !== null
   ? (bin as Record<string, unknown>)["bun"]
   : typeof bin === "string"
    ? bin
    : null;
  // Anything else (missing/invalid bin entry, escape outside the package,
  // or the postinstall placeholder) falls through to the platform package.
  if (
   typeof entry === "string" && !path.isAbsolute(entry)
  ) {
   const pkgDir = path.dirname(manifestFile);
   const candidate = path.resolve(pkgDir, entry);
   if (!path.relative(pkgDir, candidate).startsWith("..") && isExecutableFile(candidate)) {
    return { executable: candidate, source: "package" };
   }
  }
 } catch {
  /* No package-owned bun resolvable from here. */
 }
 for (const { pkg, exe } of bunPlatformPackages()) {
  try {
   const candidate = require.resolve("@oven/" + pkg + "/" + exe);
   if (isExecutableFile(candidate)) return { executable: candidate, source: "platform-package" };
  } catch {
   /* Platform optional package not installed. */
  }
 }
 return null;
}

export function bunVersionSupported(version: string): boolean {
 const parsed = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version.trim());
 if (!parsed) return false;
 const [major, minor, patch] = [Number(parsed[1]), Number(parsed[2]), Number(parsed[3])];
 return major > MIN_BUN_VERSION.major ||
  (major === MIN_BUN_VERSION.major &&
   (minor > MIN_BUN_VERSION.minor ||
    (minor === MIN_BUN_VERSION.minor && patch >= MIN_BUN_VERSION.patch)));
}

function runBunVersion(
 executable: string,
 env: NodeJS.ProcessEnv | undefined,
): Promise<{ ok: true; version: string } | { ok: false; error: string }> {
 const { promise, resolve } = Promise.withResolvers<
  { ok: true; version: string } | { ok: false; error: string }
 >();
 execFile(executable, ["--version"], {
  timeout: 1_000, maxBuffer: 1_024, encoding: "utf8", env,
 }, (error, stdout) => {
  if (error) {
   resolve({
    ok: false,
    error: error.message.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 160) || "no output",
   });
   return;
  }
  const version = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(stdout.trim());
  resolve(version ? { ok: true, version: stdout.trim() } : { ok: false, error: "version check failed" });
 });
 return promise;
}

/**
 * Presence/version evidence for the Mnemopi runtime: the optional
 * @oh-my-pi/pi-mnemopi component, the worker file, and a usable Bun executable
 * (the optional bun component first, PATH fallback). The engine is never
 * loaded and no database is opened or created. `ready` means only these
 * checks passed. Missing components name the install command.
 */
export async function describeMnemopiRuntime(
 parentUrl: string = import.meta.url,
): Promise<{ ready: boolean; reason: string }> {
 const unavailable = (reason: string) => ({ ready: false, reason: "unavailable: " + reason });
 if (!componentInstalled("mnemopi", parentUrl)) {
  return unavailable("the optional @oh-my-pi/pi-mnemopi component is not installed. Install it with: "
   + installCommand(["mnemopi", "bun"], parentUrl));
 }
 const worker = new URL(
  import.meta.url.endsWith(".ts") ? "./mnemopi-worker.ts" : "./mnemopi-worker.js",
  import.meta.url,
 );
 if (!existsSync(worker)) return unavailable("Mnemopi worker is missing; rebuild or reinstall the package");

 const owned = resolveBunExecutable(parentUrl);
 const probed = await runBunVersion(
  owned?.executable ?? "bun",
  owned ? undefined : { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
 );
 if (!probed.ok) {
  return unavailable(owned
   ? "the installed bun component did not run (" + probed.error + ")"
   : "no bun component is installed beside the extension and none was found on PATH (" +
    probed.error + "). Install it with: " + installCommand(["bun"], parentUrl));
 }
 if (!bunVersionSupported(probed.version)) {
  return unavailable("Bun >=1.3.14 is required (found " + probed.version + (owned ? "" : " on PATH") + ")");
 }
 const from = owned ? "(" + (owned.source === "package" ? "installed bun component" : "platform package") + ")" : "from PATH";
 return { ready: true, reason: "Bun " + probed.version + " " + from + " and Mnemopi package found; worker/database operation not verified" };
}
