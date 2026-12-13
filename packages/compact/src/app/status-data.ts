/** Data of `/smart-compact status`: one builder for the list and the text report. */
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "../../../shared/src/utils/config.ts";
import { deriveProjectIdFromCwd } from "../../../shared/src/utils/fingerprint.ts";
import { formatRecentIssues } from "../../../shared/src/utils/issues.ts";
import { normalizeFactKey } from "../../../shared/src/utils/text.ts";
import { branchEntryIds, isUnresolvedSessionId, resolveSessionId } from "../../../shared/src/infra/session-identity.ts";
import type { LoopOverride, OpenLoop } from "../../../shared/src/types.ts";
import { listBackups } from "../utils/backups.ts";
import { readMetricsLog } from "../utils/cache.ts";
import { branchBlockState } from "../engine/run.ts";
import { applyLoopOverrides, loadScopedCompactionState, loadScopedLoopOverrides, paddedOverrideState, saveCompactionState, saveLoopOverrides, upsertLoopOverride } from "../utils/state.ts";
import { metricDuration } from "../ui/dashboard-insights.ts";
import { buildMetricsReport, metricMs } from "../ui/metrics-report.ts";
import { formatBytes, formatStorageReport } from "../ui/storage-report.ts";
import { inspectArtifactStorage } from "./artifact-storage.ts";
import { describeEffectiveState, describeReadiness } from "./effective-state.ts";
import { createModelFeasibilityResolver } from "./model-feasibility.ts";
import { agentToolState, type SmartCompactPolicy } from "./smart-compact-policy.ts";
import type { EffectiveRuntimeState } from "./effective-state.ts";

export interface StatusRow {
 label: string;
 value: string;
 description?: string;
}

export interface StatusSection {
 title: string;
 rows: StatusRow[];
}

export interface LoopRow extends StatusRow {
 id: string;
 dismissed: boolean;
}

export type LoopChange = "pin" | "dismiss" | "priority";

export interface LoopEditor {
 /** Open loops first, dismissed ones at the end. */
 rows(): LoopRow[];
 /** Persists at once; false when the save failed and nothing changed. */
 change(id: string, change: LoopChange): boolean;
}

export interface StatusData {
 /** Sections above the open issues. */
 before: StatusSection[];
 after: StatusSection[];
 loops: LoopEditor;
 /** The full inventory, for the metrics report key. */
 storageText: string;
 /** Effective state and every recent issue, for the metrics report key. */
 diagnosticsText: string;
}

export const OPEN_ISSUES = "Open issues";
const PRIORITIES: OpenLoop["priority"][] = ["low", "normal", "high", "critical"];
const RECENT_LIMIT = 5;

function createLoopEditor(ctx: ExtensionCommandContext): LoopEditor {
 const projectId = deriveProjectIdFromCwd(ctx.cwd);
 const sessionId = resolveSessionId(ctx);
 const branch = ctx.sessionManager.getBranch();
 const ancestry = branchEntryIds(branch);
 const block = branchBlockState(branch);
 const state = projectId && !isUnresolvedSessionId(sessionId)
  ? block ?? loadScopedCompactionState({ projectId, sessionId }, ancestry)
  : null;
 let overrides: LoopOverride[] = block && state && projectId
  ? loadScopedLoopOverrides({ projectId, sessionId }, ancestry) ?? []
  : state?.loopOverrides ?? [];
 const source = state?.openLoops ?? [];
 const pinned = (loop: OpenLoop) =>
  overrides.find((item) => item.summaryKey === normalizeFactKey(loop.summary))?.pinned === true;
 const applied = () => {
  const loops = applyLoopOverrides(source, overrides);
  return [...loops.filter((loop) => loop.status !== "resolved"), ...loops.filter((loop) => loop.status === "resolved")];
 };
 return {
  rows: () => applied().map((loop) => ({
   id: loop.id,
   label: loop.summary,
   value: loop.status === "resolved" ? "dismissed"
    : [pinned(loop) ? "pinned" : "", loop.priority === "normal" ? "" : loop.priority].filter(Boolean).join(" · "),
   ...(loop.files.length ? { description: "Files: " + loop.files.join(", ") } : {}),
   dismissed: loop.status === "resolved",
  })),
  change(id, change) {
   const loop = applied().find((item) => item.id === id);
   if (!loop || !state || !projectId) return false;
   const patch = change === "pin" ? { pinned: !pinned(loop) }
    : change === "dismiss" ? { status: loop.status === "resolved" ? "open" as const : "resolved" as const }
    : { priority: PRIORITIES[(PRIORITIES.indexOf(loop.priority) + 1) % PRIORITIES.length] };
   const next = upsertLoopOverride(overrides, loop, patch);
   if (block) {
    const branchHeadId = ancestry.at(-1);
    if (!branchHeadId || !saveCompactionState(projectId, paddedOverrideState({ projectId, sessionId, branchHeadId, schemaVersion: 3 }, next))) return false;
   } else if (!saveLoopOverrides({ projectId, sessionId }, ancestry, state, next)) return false;
   overrides = next;
   return true;
  },
 };
}

function tokens(value: number | undefined): string {
 return typeof value === "number" ? value.toLocaleString("en-US") : "?";
}

function runRows(ctx: ExtensionCommandContext): StatusRow[] {
 const sessionId = resolveSessionId(ctx);
 if (isUnresolvedSessionId(sessionId)) return [];
 return readMetricsLog(200)
  .filter((entry) => entry.sessionId === sessionId)
  .slice(-RECENT_LIMIT)
  .reverse()
  .map((entry) => {
   const when = new Date(entry.ts);
   const after = typeof entry.tokensBefore === "number" && typeof entry.tokensSaved === "number"
    ? entry.tokensBefore - entry.tokensSaved : undefined;
   return {
    label: Number.isNaN(when.getTime()) ? "?" : when.toTimeString().slice(0, 5),
    value: (entry.status ?? "unknown") + " · " + tokens(entry.tokensBefore) + " → " + tokens(after) + " tokens · " + metricMs(metricDuration(entry)),
   };
  });
}

export async function buildStatus(
 ctx: ExtensionCommandContext,
 dependencies: { policy: Pick<SmartCompactPolicy, "snapshot">; getRuntimeState?: (ctx: ExtensionCommandContext) => EffectiveRuntimeState },
): Promise<StatusData> {
 const config = loadConfig();
 const snapshot = dependencies.policy.snapshot();
 const runtime = dependencies.getRuntimeState?.(ctx);
 const effectiveConfig = { ...config, autoTrigger: snapshot.autoTrigger };
 const readiness = await describeReadiness(ctx, effectiveConfig, runtime, await createModelFeasibilityResolver(ctx, effectiveConfig));
 const tool = agentToolState(snapshot, config.toolLoading);
 const storage = await inspectArtifactStorage();
 const { retention, totals } = storage;
 const backups = listBackups(retention.backupMaxFiles).length;
 const allIssues = formatRecentIssues();
 const issues = allIssues.split("\n").slice(1, 1 + RECENT_LIMIT);
 return {
  before: [
   {
    title: "State",
    rows: [
     { label: "Mode", value: config.mode + " · " + (snapshot.autoTrigger ? "automatic on pressure" : "trigger off") },
     ...readiness.blockers.map((value) => ({ label: "Blocked", value })),
     ...readiness.warnings.map((value) => ({ label: "Warning", value })),
    ],
   },
   {
    title: "Agent tool",
    rows: [{ label: "Agent tool", value: tool.state === "available" ? "available" : tool.state + " · " + tool.reason }],
   },
  ],
  after: [
   { title: "Recent issues", rows: issues.map((line) => ({ label: "", value: line.trim() })) },
   { title: "Last runs", rows: runRows(ctx) },
   {
    title: "Storage",
    rows: [
     { label: "Backups", value: backups + " · keeps up to " + retention.backupMaxFiles + " files for " + retention.backupMaxAgeDays + " days" },
     { label: "Cache", value: "pruned after " + retention.extractionCachePruneDays + " days" },
     { label: "Session files", value: storage.sessionFilesScanned + " scanned · saved output " + totals.files + " files, " + formatBytes(totals.bytes) },
    ],
   },
  ],
  loops: createLoopEditor(ctx),
  storageText: formatStorageReport(storage),
  diagnosticsText: (await describeEffectiveState(ctx, effectiveConfig, snapshot, runtime)) + "\n\n" + allIssues,
 };
}

/** Effective state, every recent issue, the metrics report, then the storage inventory: the `m` key, and the tail of the text report. */
export function fullReport(data: StatusData): string {
 return data.diagnosticsText + "\n\n" + buildMetricsReport() + "\n\n" + data.storageText;
}

export function formatStatusText(data: StatusData): string {
 const section = (title: string, rows: StatusRow[]) => [
  title,
  ...(rows.length ? rows.map((row) => "  " + (row.label ? row.label + ": " : "") + row.value) : ["  none"]),
 ].join("\n");
 return [
  "Smart compact status",
  ...data.before.map((item) => section(item.title, item.rows)),
  section(OPEN_ISSUES, data.loops.rows().map((row) => ({ label: row.label, value: row.value || "open" }))),
  ...data.after.map((item) => section(item.title, item.rows)),
  fullReport(data),
 ].join("\n\n");
}
