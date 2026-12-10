import type { CompactMetricsEntry, PipelinePhaseTiming } from "../../../shared/src/types.ts";
import { formatSummaryCounts, summarySourceSplit } from "../domain/telemetry.ts";
import { buildDashboardInsights, type DashboardInsights, metricDuration } from "./dashboard-insights.ts";
import { readMetricsLog } from "../utils/cache.ts";
import { readDamageReports } from "../utils/damage.ts";
import { BLOCK_ENGINE_ID } from "../../../shared/src/constants.ts";

export function metricMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0ms";
  if (ms >= 60_000) return (ms / 60_000).toFixed(ms >= 600_000 ? 0 : 1) + "m";
  return ms >= 1000 ? (ms / 1000).toFixed(ms >= 10000 ? 0 : 1) + "s" : Math.round(ms) + "ms";
}

export function metricPct(value: number | undefined): string {
  return typeof value === "number" && Number.isFinite(value) ? Math.round(Math.max(0, Math.min(1, value)) * 100) + "%" : "—";
}

const metricNum = (value: number | undefined): string => typeof value === "number" && Number.isFinite(value) ? value.toLocaleString() : "—";

function formatMetricRun(entry: CompactMetricsEntry, index: number): string {
  const score = typeof entry.verificationScore === "number" && Number.isFinite(entry.verificationScore) ? entry.verificationScore + "/100" : "—";
  // A row must hold one line of an eighty-column transcript; the provider comparison sits in its own section.
  const date = entry.ts ? new Date(entry.ts) : undefined;
  const pad = (value: number) => String(value).padStart(2, "0");
  const when = date ? pad(date.getMonth() + 1) + "/" + pad(date.getDate()) + " " + pad(date.getHours()) + ":" + pad(date.getMinutes()) : "unknown time";
  return String(index).padStart(2, " ") + ". " + when + " · " + (entry.mode ?? entry.profile ?? "?")
    + " · " + (entry.method ?? "?") + " · " + (entry.status ?? "?") + " · " + score + " · saved " + metricNum(entry.tokensSaved) + "t";
}

function formatPhaseTiming(phase: PipelinePhaseTiming, total: number): string {
  return "- " + phase.phase + ": " + metricMs(phase.durationMs) + " (" + (total > 0 ? Math.round((phase.durationMs / total) * 100) : 0) + "%)";
}

/** Nearest-rank percentile: the smallest value covering p% of the samples. */
function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

function average(values: number[]): number {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

function statusLabel(status?: string): string {
  return status ?? "success";
}

interface MetricsDashboardSummary {
  runs: number;
  success: number;
  timeout: number;
  error: number;
  dryRun: number;
  cancelled: number;
  discarded: number;
  /** success / (success + timeout + error): neutral statuses excluded. */
  successRate: number;
  avgDuration: number;
  p95Duration: number;
  totalCalls: number;
  totalInput: number;
  totalCacheRead: number;
  totalCacheWrite: number;
  totalOutput: number;
  totalSaved: number;
  avgScore: number;
}

interface MetricsGroupSummary {
  name: string;
  runs: number;
  avgDuration: number;
  p95Duration: number;
  avgScore: number;
  totalSaved: number;
  totalCalls: number;
  errorRate: number;
}

function summarizeDashboard(entries: CompactMetricsEntry[]): MetricsDashboardSummary {
  const durations = entries.map(metricDuration).filter(Boolean);
  const success = entries.filter(e => statusLabel(e.status) === "success").length;
  const timeout = entries.filter(e => e.status === "timeout").length;
  const error = entries.filter(e => e.status === "error" && e.failureKind !== "cancelled").length;
  const dryRun = entries.filter(e => e.status === "dry-run").length;
  const cancelled = entries.filter(e => e.status === "cancelled" || (e.status === "error" && e.failureKind === "cancelled")).length;
  const discarded = entries.filter(e => e.status === "discarded").length;
  const scored = entries.map(e => e.verificationScore).filter((v): v is number => typeof v === "number");
  // Voluntary cancellations and discarded preparation are neutral: not
  // successes, not failures.
  const evidence = success + timeout + error;
  return {
    runs: entries.length,
    success,
    timeout,
    error,
    dryRun,
    cancelled,
    discarded,
    successRate: evidence ? success / evidence : 0,
    avgDuration: Math.round(average(durations)),
    p95Duration: percentile(durations, 95),
    totalCalls: entries.reduce((sum, e) => sum + (e.totalCalls ?? 0), 0),
    totalInput: entries.reduce((sum, e) => sum + (e.totalInput ?? 0), 0),
    totalCacheRead: entries.reduce((sum, e) => sum + (e.totalCacheHit ?? 0), 0),
    totalCacheWrite: entries.reduce((sum, e) => sum + (e.totalCacheWrite ?? 0), 0),
    totalOutput: entries.reduce((sum, e) => sum + (e.totalOutput ?? 0), 0),
    totalSaved: entries.reduce((sum, e) => sum + (e.tokensSaved ?? 0), 0),
    avgScore: Math.round(average(scored)),
  };
}

function groupMetrics(entries: CompactMetricsEntry[], keyFn: (entry: CompactMetricsEntry) => string | undefined): MetricsGroupSummary[] {
  const groups = new Map<string, CompactMetricsEntry[]>();
  for (const entry of entries) {
    const key = keyFn(entry);
    if (!key) continue;
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  return [...groups.entries()].map(([name, group]) => {
    const durations = group.map(metricDuration).filter(Boolean);
    const scores = group.map(e => e.verificationScore).filter((v): v is number => typeof v === "number");
    const failures = group.filter(e => e.status === "timeout" || e.status === "error").length;
    return {
      name,
      runs: group.length,
      avgDuration: Math.round(average(durations)),
      p95Duration: percentile(durations, 95),
      avgScore: Math.round(average(scores)),
      totalSaved: group.reduce((sum, e) => sum + (e.tokensSaved ?? 0), 0),
      totalCalls: group.reduce((sum, e) => sum + (e.totalCalls ?? 0), 0),
      errorRate: group.length ? failures / group.length : 0,
    };
  }).sort((a, b) => b.runs - a.runs || a.name.localeCompare(b.name));
}

const per100 = (count: number, runs: number) => (runs ? (count * 100 / runs).toFixed(1) : "0.0");
const usd = (value: number) => "$" + value.toFixed(4);

/** The block engine's soak numbers (spec 9.1): only rows tagged engine "block/1", none when there are none. */
function engineSection(all: CompactMetricsEntry[], damage: () => { runId: string; damageScore: number }[]): string[] {
  const rows = all.filter(e => e.engine === BLOCK_ENGINE_ID);
  if (!rows.length) return [];
  const ranked = rows.filter(e => e.engineRung !== undefined);
  const rungs = [1, 2, 3].map(rung => ranked.filter(e => e.engineRung === rung).length);
  const degraded = ranked.filter(e => e.engineRung === 2 || (e.mapFallbacks ?? 0) > 0).length;
  const calls = rows.reduce((sum, e) => sum + (e.totalCalls ?? 0), 0);
  const parseFailures = rows.reduce((sum, e) => sum + (e.parseFailures ?? 0), 0);
  const blocked = new Map<string, number>();
  for (const e of rows) {
    if ((e.status === "error" || e.status === "timeout") && e.failureKind !== "cancelled") blocked.set(e.failureKind ?? "unclassified", (blocked.get(e.failureKind ?? "unclassified") ?? 0) + 1);
  }
  const durations = rows.map(metricDuration).filter(Boolean);
  const costs = rows.map(e => e.costUsd).filter((v): v is number => typeof v === "number");
  const tokens = rows.map(e => (e.totalInput ?? 0) + (e.totalOutput ?? 0));
  const damageByRun = new Map(damage().map(row => [row.runId, row.damageScore]));
  const scores = rows.flatMap(e => (e.runId && damageByRun.has(e.runId) ? [damageByRun.get(e.runId) as number] : []));
  const harmRows = rows.filter(e => e.harm);
  const harmTotals = new Map<string, number>();
  for (const e of harmRows) for (const [key, value] of Object.entries(e.harm ?? {})) harmTotals.set(key, (harmTotals.get(key) ?? 0) + value);
  return [
    "",
    "## Engine",
    "- Runs: " + rows.length + " · rung 1/2/3: " + rungs.join("/"),
    "- Fallback rate (rung 3): " + metricPct(ranked.length ? rungs[2] / ranked.length : 0) + " · degraded (rung 2 or map fallbacks): " + metricPct(ranked.length ? degraded / ranked.length : 0),
    "- Parse failures: " + per100(parseFailures, calls) + " per 100 calls",
    "- Blocked: " + ([...blocked].map(([kind, count]) => kind + "=" + count).join(", ") || "none"),
    "- Duration: p50 " + percentile(durations, 50) + "ms, p95 " + percentile(durations, 95) + "ms",
    "- Cost: " + (costs.length ? "median " + usd(percentile(costs, 50)) + ", total " + usd(costs.reduce((sum, v) => sum + v, 0)) + " over " + costs.length + " priced run(s)" : "no priced runs")
      + " · tokens (in+out): median " + percentile(tokens, 50) + ", total " + tokens.reduce((sum, v) => sum + v, 0),
    "- Damage: " + scores.length + " joined, " + scores.filter(s => s >= 50).length + " at ≥50 (" + metricPct(scores.length ? scores.filter(s => s >= 50).length / scores.length : 0) + "), mean " + (scores.length ? average(scores).toFixed(1) : "—"),
    ...(harmTotals.size ? [
      "",
      "## Strictness harm",
      "Per 100 runs (" + harmRows.length + " with counters):",
      ...[...harmTotals].sort(([a], [b]) => a.localeCompare(b)).map(([key, total]) => "- " + key + ": " + per100(total, harmRows.length)),
    ] : []),
  ];
}

export function buildMetricsReport(
  entries = readMetricsLog(100),
  prebuiltInsights?: DashboardInsights,
  damage: () => { runId: string; damageScore: number }[] = readDamageReports,
): string {
  if (!entries.length) return "No smart-compact metrics recorded yet.";
  const summary = summarizeDashboard(entries);
  const insights = prebuiltInsights ?? buildDashboardInsights(entries);
  const byMode = groupMetrics(entries, e => e.mode);
  const byProfile = groupMetrics(entries, e => e.profile);
  const byProvider = groupMetrics(entries, e => e.provider ?? e.model?.split("/")[0]);
  const summarizeGroup = (group: MetricsGroupSummary) => "- " + group.name + ": n=" + group.runs + ", avg=" + group.avgDuration + "ms, p95=" + group.p95Duration + "ms, score=" + group.avgScore + ", saved=" + group.totalSaved + "t, reliability=" + metricPct(1 - group.errorRate);
  const extractionCacheRuns = entries.filter(e => typeof e.extractionCacheHitRate === "number");
  const extractionCacheAvg = average(extractionCacheRuns.map(e => e.extractionCacheHitRate ?? 0));
  const confidence = insights.confidence;
  const quality = insights.quality;
  const providerRoutes = insights.providers.map(item =>
    "- " + item.stage + " / " + item.provider + "/" + item.model + ": n=" + item.runs +
    ", reliability=" + metricPct(item.reliability) + ", quality=" + (item.avgQuality?.toFixed(1) ?? "—") +
    " (coverage " + metricPct(item.qualityCoverage) + "), latency=" + metricMs(item.avgLatencyMs) +
    ", tokens/call=" + item.avgTokensPerCall + " (cache " + item.avgCacheReadTokensPerCall + "r/" + item.avgCacheWriteTokensPerCall + "w)"
    + (item.usageBasis === "estimated" ? " [~estimated]" : "") + (item.billing === "subscription" ? " [subscription — not API-billable]" : ""),
  );
  const preparation = insights.preparation;
  return [
    "# Smart Compact Metrics",
    "",
    "Runs: " + summary.runs + " (success " + summary.success + ", dry-run " + summary.dryRun
      + ", timeout " + summary.timeout + ", error " + summary.error
      + ", cancelled " + summary.cancelled + ", discarded " + summary.discarded + ")",
    "Reliability: " + metricPct(summary.successRate) + " over real attempts (success+timeout+error; cancellations and discards are neutral)",
    "Latency: avg " + summary.avgDuration + "ms, p95 " + summary.p95Duration + "ms",
    "LLM calls: " + summary.totalCalls + ", input " + summary.totalInput + "t, cache read " + summary.totalCacheRead + "t, cache write " + summary.totalCacheWrite + "t, output " + summary.totalOutput + "t",
    "Extraction cache: avg " + (extractionCacheRuns.length ? metricPct(extractionCacheAvg) : "—") + " across " + extractionCacheRuns.length + " measured run(s)",
    "Tokens saved: " + summary.totalSaved + "t, average verification score: " + summary.avgScore,
    "LLM summaries: " + (formatSummaryCounts(summarySourceSplit(entries)) ?? "none applied") + " across applied runs; a fallback's verification score is coverage of deterministic text, not LLM quality",
    "Data Confidence: " + confidence.score + "/100 (telemetry completeness; target ≥85 " + (confidence.targetMet ? "met" : "not met") + ")",
    "Quality Health: " + quality.healthScore + "/100 (" + quality.healthLabel + "; target ≥85 " + (quality.targetMet ? "met" : "not met") + ")",
    "Evidence: sample " + confidence.sampleScore + "/25 · schema-v2 " + confidence.schemaScore + "/25 · quality " + confidence.qualityScore + "/20 · completeness " + confidence.completenessScore + "/20 · freshness " + confidence.freshnessScore + "/10",
    ...confidence.guidance.map(item => "- " + item),
    "",
    "## Quality drilldown",
    "- Measured/missing: " + quality.measuredRuns + "/" + quality.missingRuns + "; average " + (quality.average?.toFixed(1) ?? "—") + "; median " + (quality.median?.toFixed(1) ?? "—") + "; minimum " + (quality.minimum?.toFixed(1) ?? "—"),
    "- Bands: excellent ≥90 " + quality.excellent + " · pass 75–89 " + quality.passing + " · low <75 " + quality.low,
    "- Repair: initial average " + (quality.averageInitial?.toFixed(1) ?? "—") + " · average gain " + (quality.averageRepairGain?.toFixed(1) ?? "—") + " · deterministic " + quality.deterministicPatchedRuns + " · LLM " + quality.llmPatchedRuns + " · quality floor " + quality.qualityFloorRuns + " · remaining gaps " + quality.remainingGaps,
    "",
    "## Mode comparison",
    ...(byMode.length ? byMode.map(summarizeGroup) : ["- No mode-tagged runs yet"]),
    "",
    "## Profile comparison",
    ...byProfile.map(summarizeGroup),
    "",
    "## Provider comparison",
    ...byProvider.map(summarizeGroup),
    "",
    "## Stage provider/model comparison",
    ...(providerRoutes.length ? providerRoutes : ["- No stage-route evidence yet"]),
    "",
    "## Recent provider call failures (not compaction outcomes)",
    ...entries.slice(-20).flatMap(entry => (entry.providerRoutes ?? [])
      .filter(route => route.successes < route.calls)
      .map(route => "- " + route.stage + " / " + route.provider + "/" + route.model + ": " +
        (route.calls - route.successes) + "/" + route.calls + " calls failed; " +
        (route.failures ? JSON.stringify(route.failures) : "legacy cause unclassified"))),
    "",
    "## Failure taxonomy",
    ...(Object.keys(insights.failures).length
      ? Object.entries(insights.failures).map(([kind, count]) => "- " + kind + ": " + count)
      : ["- No schema-v2 failures classified"]),
    ...(preparation.preparedRuns > 0 ? [
      "",
      "## Preparation policy",
      "- Prepared " + preparation.preparedRuns + " · used " + preparation.usedRuns + " · discarded " + preparation.discardedRuns
        + (preparation.otherOutcomes ? " · failed " + preparation.otherOutcomes : ""),
      "- Reuse rate " + (preparation.reuseRate == null ? "n/a" : metricPct(preparation.reuseRate))
        + " · median ready " + (preparation.medianReadyMs ?? "n/a") + "ms · median wait " + (preparation.medianWaitMs ?? "n/a") + "ms",
      "- Discard reasons: " + (Object.entries(preparation.discardReasons).map(([kind, count]) => kind + "=" + count).join(", ") || "none"),
      "- Discarded spend (counted once, never applied evidence): " + preparation.discardedCost.calls + " calls, "
        + preparation.discardedCost.inputTokens + "t in, " + preparation.discardedCost.cacheReadTokens + "t cache read, "
        + preparation.discardedCost.cacheWriteTokens + "t cache write, " + preparation.discardedCost.outputTokens + "t out",
    ] : []),
    "",
    "## Recent runs (last 30, all sessions)",
    ...entries.slice(-30).reverse().map((entry, i) => formatMetricRun(entry, i + 1)),
    ...(entries.at(-1)?.phaseTimings?.length ? [
      "",
      "## Latest run phase timings",
      ...entries.at(-1)!.phaseTimings!.map(phase => formatPhaseTiming(phase, metricDuration(entries.at(-1)!))),
    ] : []),
    ...engineSection(entries, damage),
  ].join("\n");
}
