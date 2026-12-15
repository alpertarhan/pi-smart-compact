import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { home } from "../infra/paths.ts";
import { findGitRoot } from "../infra/git.ts";
import { ID_PREFIX, TRUNC } from "../constants.ts";

/**
 * Patterns matching paths from dependency/infrastructure directories
 * that must not influence project identity.
 */
const NOISE_PATH_RE =
  /(?:node_modules|[/\\]\.pi[/\\]agent|[/\\]\.cache|[/\\]\.npm|[/\\]\.bun|[/\\]\.git[/\\])/;

function isProjectPath(filePath: string): boolean {
  return !NOISE_PATH_RE.test(filePath);
}

/** Hash a string seed into a short project ID. */
function hashProjectId(seed: string): string {
  return (
    ID_PREFIX.PROJECT +
    crypto
      .createHash("sha256")
      .update(seed)
      .digest("hex")
      .slice(0, TRUNC.PROJ_ID_HASH)
  );
}

/**
 * Derive a stable project ID from absolute file paths.
 */
function deriveFromAbsolutePaths(paths: string[]): string {
  const segments = paths
    .map((p) => p.replace(/^\/+/, "").split("/").filter(Boolean))
    .filter((s) => s.length >= 3);

  if (segments.length < 2) return deriveFromRelativePaths(paths);

  const dirCounts = new Map<string, number>();
  for (const segs of segments) {
    for (let depth = 3; depth <= segs.length; depth++) {
      const prefix = segs.slice(0, depth).join("/");
      dirCounts.set(prefix, (dirCounts.get(prefix) ?? 0) + 1);
    }
  }

  const threshold = Math.ceil(segments.length * 0.5);
  const candidates = [...dirCounts.entries()]
    .filter(([, count]) => count >= threshold)
    .sort((a, b) => {
      const depthDiff = b[0].split("/").length - a[0].split("/").length;
      if (depthDiff !== 0) return depthDiff;
      return b[1] - a[1];
    });

  if (candidates.length) return hashProjectId(candidates[0][0]);

  const sorted = [...segments].sort((a, b) => a.length - b.length);
  let commonDepth = 0;
  for (let d = 0; d < sorted[0].length; d++) {
    if (segments.every((s) => s[d] === sorted[0][d])) commonDepth = d + 1;
    else break;
  }
  return hashProjectId(sorted[0].slice(0, Math.max(commonDepth, 3)).join("/"));
}

/**
 * Derive a stable project ID from relative file paths.
 */
function deriveFromRelativePaths(paths: string[]): string {
  const topEntries = [
    ...new Set(
      paths.map((p) => p.split("/").filter(Boolean)[0]).filter(Boolean),
    ),
  ].sort();

  const dir2Counts = new Map<string, number>();
  for (const p of paths) {
    const segs = p.split("/").filter(Boolean);
    if (segs.length >= 2) {
      const d2 = segs.slice(0, TRUNC.FINGERPRINT_SEG).join("/");
      dir2Counts.set(d2, (dir2Counts.get(d2) ?? 0) + 1);
    }
  }

  const stableDirs = [...dir2Counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, TRUNC.CONV_HASH)
    .map(([d]) => d)
    .sort();

  return hashProjectId(topEntries.join(",") + "|" + stableDirs.join(","));
}

function physicalPath(dir: string): string | null {
  try { return fs.realpathSync(dir); }
  catch (error) {
    // A host may supply a not-yet-created cwd. Do not trust inaccessible or cyclic paths.
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? dir : null;
  }
}

export function deriveProjectIdFromCwd(cwd: string): string | null {
  if (typeof cwd !== "string" || !cwd.trim()) return null;
  const resolved = path.resolve(cwd);
  const physical = physicalPath(resolved);
  const userHome = physicalPath(path.resolve(home()));
  if (!physical || !userHome || physical === userHome || physical === path.parse(physical).root) return null;

  // A dotfiles repository makes HOME the git root of otherwise unrelated directories.
  const root = findGitRoot(physical);
  if (!root) return hashProjectId(resolved);
  const project = root === physical ? physical : physicalPath(root);
  if (!project || project === userHome || project === path.parse(project).root) return null;
  return hashProjectId(root);
}

/** The id that stands for "no project" (HOME, root): nothing may be stored under it, or every such session shares it. */
export function isSharedProjectId(projectId: string): boolean {
  return projectId === "unknown";
}

/**
 * Generate a stable project ID.
 *
 * Priority:
 *  1. cwd / git root — most reliable, survives discussion-only sessions
 *  2. Extraction file paths — absolute → deep ancestor, relative → dir fingerprint
 *  3. sessionId — last resort, never collides but never shares state either
 *
 * Using cwd/git-root as primary prevents cross-project fingerprint contamination
 * when a session has no file operations (review, discussion, debugging).
 */
export function deriveProjectId(
  cwd: string,
  evidence: { modifiedFiles: readonly { path: string }[]; readFiles: readonly string[] },
  sessionId?: string,
): string {
  // Priority 1: cwd / git root (most stable across sessions)
  const cwdProjectId = deriveProjectIdFromCwd(cwd);
  if (cwdProjectId) return cwdProjectId;
  // A real cwd that is refused (HOME, filesystem root) must not fall back to paths or the session.
  if (typeof cwd === "string" && cwd.trim()) return "unknown";

  // Priority 2: file paths from tool results
  const allPaths = [
    ...evidence.modifiedFiles.map((f) => f.path),
    ...evidence.readFiles,
  ].filter(isProjectPath);

  if (allPaths.length) {
    const absolutePaths = allPaths.filter((p) => p.startsWith("/"));
    const relativePaths = allPaths.filter((p) => !p.startsWith("/"));

    if (absolutePaths.length >= 2) {
      return deriveFromAbsolutePaths(absolutePaths);
    }
    if (relativePaths.length >= 2) {
      return deriveFromRelativePaths(relativePaths);
    }
    return hashProjectId(allPaths.sort().join("|"));
  }

  // Priority 3: sessionId — unique but isolated per session
  if (sessionId && sessionId !== "unknown") {
    return hashProjectId("session-" + sessionId);
  }

  return "unknown";
}
