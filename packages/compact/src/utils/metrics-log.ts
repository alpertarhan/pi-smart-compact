import fs from "node:fs";
import type { CompactMetricsEntry } from "../../../shared/src/types.ts";
import { errorDetail, recordIssue, reportIssue } from "../../../shared/src/utils/issues.ts";
import { metricsLogFile } from "../../../shared/src/infra/paths.ts";
import { appendLineLockedAsync } from "../../../shared/src/infra/fs.ts";
import { RUNTIME_LOG_MAX_BYTES } from "../../../shared/src/constants.ts";
import { getMetricsSummary } from "./llm-call.ts";
import type { SmartCompactServices } from "../infra/services.ts";

// ── Metrics log ──
/** Append a metrics entry; the caller supplies every metric field. */
export async function appendMetricsSnapshot(
 sessionId: string,
 snapshot: Omit<CompactMetricsEntry, "ts" | "sessionId">,
): Promise<boolean> {
 try {
  await appendLineLockedAsync(
   metricsLogFile(),
   JSON.stringify({ ts: new Date().toISOString(), sessionId, ...snapshot }),
   RUNTIME_LOG_MAX_BYTES,
  );
  return true;
 } catch (error) {
  recordIssue({ key: "metrics.append", message: "Metrics could not be recorded (" + errorDetail(error) + ").", error });
  return false;
 }
}

export async function appendMetricsLog(
 sessionId: string,
 extra: Partial<Omit<CompactMetricsEntry, "ts" | "sessionId" | keyof ReturnType<typeof getMetricsSummary>>> | undefined,
 services: SmartCompactServices,
): Promise<boolean> {
 try {
  return await appendMetricsSnapshot(sessionId, { ...getMetricsSummary(services), ...extra });
 } catch (error) {
  recordIssue({ key: "metrics.append", message: "Metrics could not be recorded (" + errorDetail(error) + ").", error });
  return false;
 }
}

/**
 * Read the last `limit` valid entries from the metrics log without loading
 * the whole file. We start from the tail, walking backwards in 64 KB chunks
 * until we have enough lines (`limit * 4` raw lines is a generous safety
 * factor against corrupt entries that get filtered out).
 *
 * Behavior guarantees:
 *   - At most `limit` entries returned (always sliced from the tail).
 *   - Corrupt JSON lines are dropped with a warning, NOT counted toward limit.
 *   - Returned in chronological order (oldest -> newest within the window).
 */
export function readMetricsLog(limit = 100): CompactMetricsEntry[] {
 try {
  const logPath = metricsLogFile();
  if (!fs.existsSync(logPath)) return [];
  const stat = fs.statSync(logPath);
  const TAIL_CHUNK = 64 * 1024;
  // Heuristic budget: most lines are ~400 B; reading limit*8 lines worth of
  // bytes gives plenty of headroom while staying well under a 1 MB read for
  // limit=200. Cap by file size so we never read past the start.
  const wantBytes = Math.min(
   stat.size,
   Math.max(TAIL_CHUNK, limit * 8 * 512),
  );
  const startPos = Math.max(0, stat.size - wantBytes);

  const fd = fs.openSync(logPath, "r");
  try {
   const buf = Buffer.alloc(wantBytes);
   const bytesRead = fs.readSync(fd, buf, 0, wantBytes, startPos);
   let text = buf.subarray(0, bytesRead).toString("utf8");
   // Drop the (potentially) partial first line when we didn't start at
   // byte 0; otherwise we'd half-parse it and emit a corrupt warning.
   if (startPos > 0) {
    const nl = text.indexOf("\n");
    if (nl >= 0) text = text.slice(nl + 1);
   }
   const lines = text.split("\n").filter(Boolean);
   const entries: CompactMetricsEntry[] = [];
   for (const line of lines) {
    try {
     entries.push(JSON.parse(line) as CompactMetricsEntry);
    } catch {
     recordIssue({ key: "metrics.corrupt-line", message: "Skipped a corrupt line in the metrics log. Reports may omit one run." });
    }
   }
   return entries.slice(-limit);
  } finally {
   fs.closeSync(fd);
  }
 } catch (e) {
  reportIssue({ key: "metrics.read", message: "Metrics log could not be read (" + errorDetail(e) + "). Reports are empty. Check the Smart Compact cache directory.", error: e });
  return [];
 }
}
