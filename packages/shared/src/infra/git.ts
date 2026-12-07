/**
 * Git root resolver with a bounded, expiring cwd cache.
 *
 * Positive entries avoid repeated synchronous `git rev-parse` calls during
 * compaction. Negative entries use a short TTL because a directory may become
 * a repository while the extension process is still running.
 */

import { execSync } from "node:child_process";
import path from "node:path";
import { lruGet, lruSet } from "../utils/lru.ts";
import * as log from "../utils/logger.ts";

const POSITIVE_TTL_MS = 5 * 60_000;
const NEGATIVE_TTL_MS = 5_000;
const ROOT_CACHE_MAX = 128;
const ROOT_CACHE = new Map<string, { root: string | null; expiresAt: number }>();

export function findGitRoot(cwd: string, now = Date.now()): string | null {
  if (!cwd) return null;
  const key = path.resolve(cwd);
  const cached = lruGet(ROOT_CACHE, key);
  if (cached && cached.expiresAt > now) return cached.root;
  let root: string | null = null;
  try {
    const out = execSync("git rev-parse --show-toplevel", {
      cwd: key, encoding: "utf-8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"],
    });
    root = out.trim() || null;
  } catch (e) {
    log.debug("git rev-parse failed for " + key, e);
  }
  lruSet(ROOT_CACHE, key, { root, expiresAt: now + (root ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS) }, ROOT_CACHE_MAX);
  return root;
}

/** Test helper — clears the cache between runs. */
export function _resetGitRootCacheForTests(): void {
  ROOT_CACHE.clear();
}
