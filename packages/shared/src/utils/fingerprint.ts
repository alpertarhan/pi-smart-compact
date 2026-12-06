/**
 * Lightweight project fingerprint for cross-session context.
 * Stores basic project metadata to improve compaction accuracy.
 */

import path from "node:path";
import crypto from "node:crypto";
import type { StructuredExtraction } from "../../../../src/types.ts";
import { errorDetail, recordIssue } from "./issues.ts";
import { home, projectFingerprintFile } from "../infra/paths.ts";
import {
  acquireLock,
  ensureDir,
  writeJsonSync,
  readJsonSync,
} from "../infra/fs.ts";
import { findGitRoot as findGitRootCached } from "../infra/git.ts";
import { THIRTY_DAYS_MS, ID_PREFIX, TRUNC } from "../../../../src/constants.ts";

export interface ProjectFingerprint {
  id: string;
  language: string;
  framework: string | null;
  keyDirectories: string[];
  knownFiles: string[];
  sessionCount: number;
  /** Hashed session identities tracked after distinct-session accounting shipped. */
  knownSessionIds?: string[];
  /** Historical count not attributable to a stored session identity. */
  legacySessionCount?: number;
  updatedAt: number;
}

// Language detection heuristics from file extensions
const LANG_MAP: Record<string, string> = {
  ".ts": "typescript",
  ".tsx": "typescript",
  ".js": "javascript",
  ".jsx": "javascript",
  ".rs": "rust",
  ".py": "python",
  ".go": "go",
  ".java": "java",
  ".rb": "ruby",
  ".cs": "csharp",
  ".cpp": "cpp",
  ".c": "c",
  ".h": "c",
  ".swift": "swift",
  ".kt": "kotlin",
  ".php": "php",
};

// Framework detection from file paths and names
const FRAMEWORK_SIGNALS: Array<{ pattern: RegExp; framework: string }> = [
  { pattern: /next\.config/i, framework: "nextjs" },
  { pattern: /nuxt\.config/i, framework: "nuxt" },
  { pattern: /vite\.config/i, framework: "vite" },
  { pattern: /astro\.config/i, framework: "astro" },
  { pattern: /tailwind\.config/i, framework: "tailwind" },
  { pattern: /django/i, framework: "django" },
  { pattern: /flask/i, framework: "flask" },
  { pattern: /cargo\.toml/i, framework: "cargo" },
  { pattern: /go\.mod/i, framework: "go-modules" },
  { pattern: /Gemfile/i, framework: "bundler" },
  { pattern: /package\.json/i, framework: "node" },
];

function getFingerprintPath(projectId: string): string {
  return projectFingerprintFile(projectId);
}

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
 * Find the git root for the current working directory.
 * Returns null if not in a git repo.
 *
 * Implementation is delegated to `infra/git.ts` which caches per cwd so that
 * the auto-trigger code path does not pay the execSync cost on every run.
 */
export function findGitRoot(cwd: string): string | null {
  return findGitRootCached(cwd);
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

/** Project id from the cwd (or its git root); null for an empty cwd, HOME or the filesystem root. */
export function deriveProjectIdFromCwd(cwd: string): string | null {
  if (typeof cwd !== "string" || !cwd.trim()) return null;
  const resolved = path.resolve(cwd);
  if (
    resolved === path.parse(resolved).root ||
    resolved === path.resolve(home())
  ) {
    return null;
  }
  return hashProjectId(findGitRoot(resolved) ?? resolved);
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
  extraction: StructuredExtraction,
  sessionId?: string,
): string {
  // Priority 1: cwd / git root (most stable across sessions)
  const cwdProjectId = deriveProjectIdFromCwd(cwd);
  if (cwdProjectId) return cwdProjectId;
  // A real cwd that is refused (HOME, filesystem root) must not fall back to paths or the session.
  if (typeof cwd === "string" && cwd.trim()) return "unknown";

  // Priority 2: file paths from extraction
  const allPaths = [
    ...extraction.modifiedFiles.map((f) => f.path),
    ...extraction.readFiles,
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

/**
 * Detect language from file extensions in extraction data.
 */
function detectLanguage(extraction: StructuredExtraction): string {
  const extCounts = new Map<string, number>();
  for (const f of extraction.modifiedFiles) {
    const ext = path.extname(f.path).toLowerCase();
    if (ext && LANG_MAP[ext]) {
      extCounts.set(LANG_MAP[ext], (extCounts.get(LANG_MAP[ext]) ?? 0) + 1);
    }
  }
  for (const f of extraction.readFiles) {
    const ext = path.extname(f).toLowerCase();
    if (ext && LANG_MAP[ext]) {
      extCounts.set(LANG_MAP[ext], (extCounts.get(LANG_MAP[ext]) ?? 0) + 1);
    }
  }
  if (!extCounts.size) return "unknown";
  return [...extCounts.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

/**
 * Detect framework from file paths.
 */
function detectFramework(extraction: StructuredExtraction): string | null {
  const allPaths =
    extraction.readFiles.join(" ") +
    " " +
    extraction.modifiedFiles.map((f) => f.path).join(" ");
  for (const { pattern, framework } of FRAMEWORK_SIGNALS) {
    if (pattern.test(allPaths)) return framework;
  }
  return null;
}

/**
 * Extract key directory patterns from file paths.
 */
function extractKeyDirs(
  extraction: StructuredExtraction,
  maxDirs = 8,
): string[] {
  const dirCounts = new Map<string, number>();
  for (const f of extraction.modifiedFiles) {
    const parts = f.path.split("/");
    if (parts.length > 1) {
      const dir = parts.slice(0, -1).join("/");
      dirCounts.set(dir, (dirCounts.get(dir) ?? 0) + 1);
    }
  }
  return [...dirCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxDirs)
    .map(([d]) => d);
}

/**
 * Load project fingerprint from cache.
 */
function readProjectFingerprint(projectId: string): ProjectFingerprint | null {
  return readJsonSync<ProjectFingerprint>(getFingerprintPath(projectId));
}

/** Descriptive facts expire after 30 idle days; counters outlive them. */
function isFresh(data: ProjectFingerprint): boolean {
  return Date.now() - data.updatedAt <= THIRTY_DAYS_MS;
}

export function loadProjectFingerprint(
  projectId: string,
): ProjectFingerprint | null {
  const data = readProjectFingerprint(projectId);
  if (!data) return null;
  if (!isFresh(data)) return null;
  return data;
}

/**
 * Save/update project fingerprint after compaction.
 *
 * Atomic temp+rename via writeJsonSync prevents a crash from leaving a
 * truncated JSON file behind. The next session would otherwise lose the
 * sessionCount counter or worse, throw on parse.
 */
export async function saveProjectFingerprint(
  projectId: string,
  sessionId: string,
  extraction: StructuredExtraction,
): Promise<boolean> {
  try {
    const fingerprintPath = getFingerprintPath(projectId);
    ensureDir(path.dirname(fingerprintPath));
    const release = await acquireLock(fingerprintPath);
    try {
      // The 30-day TTL in loadProjectFingerprint keeps stale facts out of
      // prompts; saving must still build on the stored counters/history
      // instead of restarting the session count after a quiet month.
      const stored = readProjectFingerprint(projectId);
      // Descriptive facts (files, directories, language, framework) carry over
      // only while fresh, so an expired record is re-detected, not revived.
      const existing = stored && isFresh(stored) ? stored : null;
      const newKnownFiles = [
        ...new Set([
          ...(existing?.knownFiles ?? []),
          ...extraction.modifiedFiles.map((f) => f.path),
          ...extraction.readFiles,
        ]),
      ].slice(-50); // Keep last 50 unique files

      const detectedLanguage = detectLanguage(extraction);
      const detectedFramework = detectFramework(extraction);
      const keyDirectories = [
        ...new Set([
          ...(existing?.keyDirectories ?? []),
          ...extractKeyDirs(extraction),
        ]),
      ].slice(-20);
      const sessionKey = crypto
        .createHash("sha256")
        .update(sessionId)
        .digest("hex")
        .slice(0, 24);
      const baseLegacySessionCount =
        stored?.legacySessionCount ??
        (stored
          ? Math.max(
              0,
              stored.sessionCount - (stored.knownSessionIds?.length ?? 1),
            )
          : 0);
      const allKnownSessionIds = [
        ...new Set([...(stored?.knownSessionIds ?? []), sessionKey]),
      ];
      const retiredSessionCount = Math.max(
        0,
        allKnownSessionIds.length - 1_000,
      );
      const knownSessionIds = allKnownSessionIds.slice(-1_000);
      const legacySessionCount = baseLegacySessionCount + retiredSessionCount;
      const fingerprint: ProjectFingerprint = {
        id: projectId,
        language:
          existing?.language && existing.language !== "unknown"
            ? existing.language
            : detectedLanguage,
        framework: existing?.framework ?? detectedFramework,
        keyDirectories,
        knownFiles: newKnownFiles,
        sessionCount: legacySessionCount + knownSessionIds.length,
        knownSessionIds,
        legacySessionCount,
        updatedAt: Date.now(),
      };

      writeJsonSync(fingerprintPath, fingerprint, true);
    } finally {
      release();
    }
    return true;
  } catch (error) {
    recordIssue({ key: "fingerprint.save", message: "Project fingerprint could not be saved (" + errorDetail(error) + ").", error });
    return false;
  }
}

/**
 * Build a project context string for injection into prompts.
 */
export function buildProjectContext(
  fingerprint: ProjectFingerprint | null,
): string {
  if (!fingerprint) return "";
  return [
    "## Project Context (learned from " +
      fingerprint.sessionCount +
      " session(s))",
    "Language: " + fingerprint.language,
    fingerprint.framework ? "Framework: " + fingerprint.framework : "",
    fingerprint.keyDirectories.length
      ? "Key dirs: " + fingerprint.keyDirectories.join(", ")
      : "",
  ]
    .filter(Boolean)
    .join("\n");
}
