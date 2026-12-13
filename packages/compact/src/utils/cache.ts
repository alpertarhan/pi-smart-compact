/**
 * Re-exports of the tracked LLM call (llm-call.ts) and the run metrics log
 * (metrics-log.ts), plus cleanup of extraction caches that earlier builds left on disk.
 */

import fs from "node:fs";
import path from "node:path";
import * as log from "../../../shared/src/utils/logger.ts";
import { smartCompactCacheDir } from "../../../shared/src/infra/paths.ts";
import { EXTRACTION_CACHE_PREFIX, SEVEN_DAYS_MS } from "../../../shared/src/constants.ts";
export { effectivePromptInputTokens, getMetricsSummary, trackedComplete } from "./llm-call.ts";
export { appendMetricsSnapshot, readMetricsLog } from "./metrics-log.ts";

/**
 * Nothing reads or writes the per-session extraction cache any more; delete the
 * files (and orphaned temp files) earlier builds left in the cache directory.
 * Returns the number of files removed.
 */
export function sweepLegacyExtractionCaches(): number {
 let removed = 0;
 try {
  const dir = path.dirname(smartCompactCacheDir());
  if (!fs.existsSync(dir)) return 0;
  const cutoff = Date.now() - SEVEN_DAYS_MS;
  for (const name of fs.readdirSync(dir)) {
   if (!name.startsWith(EXTRACTION_CACHE_PREFIX) || !(name.endsWith(".json") || name.includes(".json.tmp."))) continue;
   try {
    const file = path.join(dir, name);
    // rc.1 may still be writing its cache while both versions coexist.
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.mtimeMs >= cutoff) continue;
    fs.unlinkSync(file);
    removed++;
   } catch (e) {
    log.debug("legacy extraction-cache unlink failed", e);
   }
  }
 } catch (e) {
  log.debug("legacy extraction-cache sweep failed", e);
 }
 return removed;
}
