/** Data of `/smart-compact status`: one builder for the list and the text report. */
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { compactConfig, type SmartExtensions } from "../../../shared/src/app/extensions.ts";
import { deriveProjectIdFromCwd } from "../../../shared/src/utils/fingerprint.ts";
import { formatRecentIssues } from "../../../shared/src/utils/issues.ts";
import { normalizeFactKey } from "../../../shared/src/utils/text.ts";
import { branchEntryIds, isUnresolvedSessionId, resolveSessionId } from "../../../shared/src/infra/session-identity.ts";
import type { LoopOverride, OpenLoop } from "../../../shared/src/types.ts";
import { listBackups } from "../utils/backups.ts";
import { readMetricsLog } from "../utils/cache.ts";
import { branchBlockState } from "../engine/plan.ts";
import { applyLoopOverrides, loadScopedCompactionState, loadScopedLoopOverrides, paddedOverrideState, saveCompactionState, saveLoopOverrides, upsertLoopOverride } from "../utils/state.ts";
import { metricDuration } from "../ui/dashboard-insights.ts";
import { buildMetricsReport, metricMs } from "../ui/metrics-report.ts";
import { formatBytes, formatStorageReport } from "../ui/storage-report.ts";
import { inspectArtifactStorage } from "./artifact-storage.ts";
import { START_WHEN } from "../ui/settings-categories.ts";
import { describeEffectiveState, describeReadiness } from "./effective-state.ts";
import { memoryToolsLine } from "./external-memory.ts";
import { createModelFeasibilityResolver } from "./model-feasibility.ts";
import { agentToolState, type SmartCompactPolicy } from "./smart-compact-policy.ts";
import type { EffectiveRuntimeState } from "./effective-state.ts";

interface StatusRow {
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

interface LoopEditor {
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
 storage(signal?: AbortSignal): Promise<{ rows: StatusRow[]; text: string }>;
 metrics(): Promise<string>;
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

async function storage(signal?: AbortSignal) {
 const report = await inspectArtifactStorage(signal);
 const { retention, totals } = report;
 const backups = listBackups(retention.backupMaxFiles).length;
 const rows = [
  { label: "Backups", value: backups + " · keeps up to " + retention.backupMaxFiles + " files for " + retention.backupMaxAgeDays + " days" },
  { label: "Cache", value: "pruned after " + retention.legacyCachePruneDays + " days" },
  { label: "Session files", value: report.sessionFilesScanned + " scanned" + (report.scanComplete ? "" : " (incomplete)") +
   " · saved output " + totals.files + " files, " + formatBytes(totals.bytes) },
 ];
 return { rows, text: formatStorageReport(report) };
}

export async function buildStatus(
 ctx: ExtensionCommandContext,
 dependencies: { policy: Pick<SmartCompactPolicy, "snapshot">; extensions?: SmartExtensions; getRuntimeState?: (ctx: ExtensionCommandContext) => EffectiveRuntimeState },
 activeTools: readonly string[] = [],
): Promise<StatusData> {
 const config = compactConfig(dependencies.extensions);
 const snapshot = dependencies.policy.snapshot();
 const runtime = dependencies.getRuntimeState?.(ctx);
 const memory = dependencies.extensions?.memory;
 const effectiveConfig = { ...config, autoTrigger: snapshot.autoTrigger };
 const backend = await memory?.readiness(config);
 // Planning a full summary reads and prices the branch. Do that only for a detailed report.
 const interactive = ctx.hasUI && ctx.mode === "tui";
 const check = async () => describeReadiness(ctx, effectiveConfig, runtime, await createModelFeasibilityResolver(ctx, effectiveConfig));
 const readiness = interactive ? await describeReadiness(ctx, effectiveConfig, runtime) : await check();
 const tool = agentToolState(snapshot, config.toolLoading, runtime?.compactionReachable);
 const externalMemory = memoryToolsLine(activeTools);
 const allIssues = formatRecentIssues();
 const issues = allIssues.split("\n").slice(1, 1 + RECENT_LIMIT);
 return {
  before: [
   {
    title: "State",
    rows: [
     { label: "Mode", value: config.mode + " · " + (snapshot.autoTrigger ? START_WHEN[config.autoTriggerStrategy] : "trigger off") },
     ...readiness.blockers.map((value) => ({ label: "Blocked", value })),
     ...readiness.warnings.map((value) => ({ label: "Warning", value })),
     ...(backend ? [{ label: "Memory readiness", value: backend.reason }] : []),
     ...(externalMemory ? [{ label: "External memory", value: externalMemory }] : []),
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
  ],
  loops: createLoopEditor(ctx),
  storage,
  async metrics() {
   const details = await describeEffectiveState(ctx, effectiveConfig, snapshot, runtime, memory);
   const checked = interactive ? await check() : undefined;
   const extra = checked ? [...checked.blockers, ...checked.warnings.filter(warning => !readiness.warnings.includes(warning))] : [];
   return [details, ...extra, allIssues, buildMetricsReport()].join("\n\n");
  },
 };
}

export async function formatStatusText(data: StatusData): Promise<string> {
 const inventory = await data.storage();
 const section = (title: string, rows: StatusRow[]) => [
  title,
  ...(rows.length ? rows.map((row) => "  " + (row.label ? row.label + ": " : "") + row.value) : ["  none"]),
 ].join("\n");
 return [
  "Smart compact status",
  ...data.before.map((item) => section(item.title, item.rows)),
  section(OPEN_ISSUES, data.loops.rows().map((row) => ({ label: row.label, value: row.value || "open" }))),
  ...data.after.map((item) => section(item.title, item.rows)),
  section("Storage", inventory.rows),
  await data.metrics(),
  inventory.text,
 ].join("\n\n");
}
