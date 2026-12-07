import type { CompactMetricsEntry } from "../../../shared/src/types.ts";
import { formatSummaryCounts, summarySourceSplit } from "../domain/telemetry.ts";
import { buildDashboardInsights, type DashboardInsights } from "./dashboard-insights.ts";
import { readMetricsLog } from "../utils/cache.ts";
import { metricDuration, metricMs, metricPct } from "./dashboard-format.ts";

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

export function buildLocalDashboardInsights(
  entries = readMetricsLog(200),
): DashboardInsights {
  return buildDashboardInsights(entries);
}

export function buildMetricsReport(
  entries = readMetricsLog(100),
  prebuiltInsights?: DashboardInsights,
): string {
  if (!entries.length) return "No smart-compact metrics recorded yet.";
  const summary = summarizeDashboard(entries);
  const insights = prebuiltInsights ?? buildLocalDashboardInsights(entries);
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
  ].join("\n");
}
