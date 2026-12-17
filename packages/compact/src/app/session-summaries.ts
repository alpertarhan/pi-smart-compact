import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BLOCK_ENGINE_ID } from "../../../shared/src/constants.ts";
import { isUnresolvedSessionId } from "../../../shared/src/infra/session-identity.ts";
import type { CompactMetricsEntry, SmartCompactDetails } from "../../../shared/src/types.ts";
import { isValidSmartCompactDetails } from "../../../shared/src/utils/type-guards.ts";
import { formatSummarySplit, summarySourceOf, summarySourceSplit } from "../domain/telemetry.ts";
import { readMetricsLog } from "../utils/metrics-log.ts";

type AppliedRun = Pick<CompactMetricsEntry, "runId" | "status" | "summarySource">;
const MAX_SESSION_ENTRIES = 100_000;

export function recentSessionRuns(sessionId: string): CompactMetricsEntry[] {
  return isUnresolvedSessionId(sessionId) ? [] : readMetricsLog(200).filter(entry => entry?.sessionId === sessionId);
}

function appliedSummaries(ctx: ExtensionContext, sessionId: string): AppliedRun[] | undefined {
  try {
    const manager: ExtensionContext["sessionManager"] & { getEntryCount?: () => number } = ctx.sessionManager;
    const header = manager?.getHeader?.();
    // Forks copy their parent's entries. Pi omits the parent marker for fileless forks.
    if (header?.id !== sessionId || header.parentSession !== undefined || !manager.getSessionFile?.()) return;
    // getEntries copies the whole session, including siblings. Not every Pi host exposes the cheap count.
    const count = manager.getEntryCount?.();
    if (count === undefined || !Number.isSafeInteger(count) || count < 0 || count > MAX_SESSION_ENTRIES) return;
    const entries = manager.getEntries();
    if (entries.length !== count) return;
    const runs: AppliedRun[] = [];
    for (const entry of entries) {
      if (entry.type !== "compaction" || entry.fromHook !== true) continue;
      const details = entry.details;
      if (!isValidSmartCompactDetails(details) || !details.runId || details.method === "native"
        || (details.engine !== undefined && details.engine !== BLOCK_ENGINE_ID)) continue;
      // Session methods are compatibility labels: even a notes-only block records "eesv".
      const summarySource = summarySourceOf({ summarySource: details.summarySource });
      if (!summarySource) return;
      runs.push({ status: "success", runId: details.runId, summarySource });
    }
    return runs.length ? runs : undefined;
  } catch {
    // A limited or unavailable session manager must not interrupt an applied compaction.
    return;
  }
}

export function sessionSummaries(
  ctx: ExtensionContext,
  sessionId: string,
  recent?: readonly CompactMetricsEntry[],
  current?: SmartCompactDetails,
) {
  const applied = appliedSummaries(ctx, sessionId);
  const runs = applied ?? recent ?? recentSessionRuns(sessionId);
  // The commit is authoritative whether or not its metrics write succeeded.
  const split = summarySourceSplit(current
    ? [...runs.filter(run => !current.runId || run.runId !== current.runId), { status: "success", summarySource: current.summarySource }]
    : runs);
  const counts = formatSummarySplit(split);
  return {
    text: counts && (applied ? "" : "Recent records only: ") + counts + " this session",
    consecutiveFallbacks: split.consecutiveFallbacks,
  };
}
