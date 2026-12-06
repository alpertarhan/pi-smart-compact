import type { CompactMetricsEntry, PreparationDiscardReason, SummarySource, TelemetryFailureKind } from "../types.ts";

const SUMMARY_SOURCES: ReadonlySet<string> = new Set<SummarySource>(["llm", "fallback", "zero-call"]);

/**
 * Who wrote the committed summary. A persisted `summarySource` wins; older
 * records derive it from the metrics method: "heuristic" is only ever the
 * deterministic fallback, a zero-call plan records "zero-call" (replayed as
 * "heuristic-cache"), and a quality floor replaced model text with the
 * deterministic summary. Native and unknown engines have no summary source.
 */
export function summarySourceOf(
 run: Pick<CompactMetricsEntry, "method" | "qualityFloorUsed" | "summarySource">,
): SummarySource | undefined {
 if (typeof run.summarySource === "string" && SUMMARY_SOURCES.has(run.summarySource)) return run.summarySource;
 switch (run.method) {
  case "zero-call": case "heuristic-cache": return "zero-call";
  case "heuristic": return "fallback";
  case "eesv": case "single-pass": case "eesv-cache": case "single-pass-cache":
   return run.qualityFloorUsed ? "fallback" : "llm";
  default: return undefined;
 }
}

export interface SummarySourceSplit {
 llm: number;
 fallback: number;
 zeroCall: number;
 /** Trailing fallbacks among LLM summary attempts, newest last. */
 consecutiveFallbacks: number;
}

/** Host-applied runs by summary source, oldest to newest. */
export function summarySourceSplit(
 entries: readonly Pick<CompactMetricsEntry, "status" | "method" | "qualityFloorUsed" | "summarySource">[],
): SummarySourceSplit {
 const split: SummarySourceSplit = { llm: 0, fallback: 0, zeroCall: 0, consecutiveFallbacks: 0 };
 for (const entry of entries) {
  if (entry?.status !== "success") continue;
  const source = summarySourceOf(entry);
  if (source === "llm") { split.llm++; split.consecutiveFallbacks = 0; }
  else if (source === "fallback") { split.fallback++; split.consecutiveFallbacks++; }
  else if (source === "zero-call") split.zeroCall++;
 }
 return split;
}

/** "0/32 (32 deterministic fallback)" for rows that carry their own label; undefined without summaries. */
export function formatSummaryCounts(split: SummarySourceSplit): string | undefined {
 const attempts = split.llm + split.fallback;
 if (!attempts && !split.zeroCall) return undefined;
 return split.llm + "/" + attempts
  + (split.fallback ? " (" + split.fallback + " deterministic fallback)" : "")
  + (split.zeroCall ? " · " + split.zeroCall + " zero-call by plan" : "");
}

/** "LLM summaries 0/32 (32 deterministic fallback)"; undefined without summaries. */
export function formatSummarySplit(split: SummarySourceSplit): string | undefined {
 const counts = formatSummaryCounts(split);
 return counts && "LLM summaries " + counts;
}

export interface PrivacySafeTelemetryAggregate {
 version: string;
 /** "unknown" when an entry carries no explicit channel; never silently stable. */
 channel: "stable" | "canary" | "unknown";
 provider: string;
 model: string;
 runs: number;
 /** Host-confirmed applies only. */
 successes: number;
 avgQuality: number | null;
 avgLatencyMs: number;
 inputTokens: number;
 cacheReadTokens: number;
 cacheWriteTokens: number;
 outputTokens: number;
}

/** Content-free policy measurements for speculative preparation. */
export interface PreparationPolicyStats {
 preparedRuns: number;
 usedRuns: number;
 discardedRuns: number;
 /** Prepared runs that ended in timeout/error — real failures, not discards. */
 otherOutcomes: number;
 discardReasons: Partial<Record<PreparationDiscardReason, number>>;
 medianReadyMs: number | null;
 medianWaitMs: number | null;
 /** used / (used + discarded); null before the first resolvable outcome. */
 reuseRate: number | null;
 /** Spend on work that never applied; counted once, never in the applied cohort. */
 discardedCost: {
  calls: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
 };
}

/** Aggregate visibility for existing verifier-provenance fields. */
export interface QualityProvenanceStats {
 measuredRuns: number;
 avgInitialQuality: number | null;
 avgRepairGain: number | null;
 deterministicPatchRuns: number;
 llmPatchRuns: number;
 qualityFloorRuns: number;
}

export interface PrivacySafeTelemetry {
 generatedAt: string;
 totalRuns: number;
 aggregates: PrivacySafeTelemetryAggregate[];
 failures: Partial<Record<TelemetryFailureKind, number>>;
 preparation: PreparationPolicyStats;
 qualityProvenance: QualityProvenanceStats;
 privacy: "aggregate-only; no session ids, project ids, prompts, summaries, paths, or error text";
}

function errorFields(error: unknown, seen = new Set<object>()): { name: string; message: string; status: number | null; code: string } {
 if (!error || typeof error !== "object") {
  return { name: "", message: String(error ?? ""), status: null, code: "" };
 }
 if (seen.has(error) || seen.size >= 8) return { name: "", message: "", status: null, code: "" };
 seen.add(error);
 const value = error as { name?: unknown; message?: unknown; status?: unknown; statusCode?: unknown; code?: unknown; cause?: unknown };
 const cause = value.cause ? errorFields(value.cause, seen) : null;
 const numericStatus = Number(value.status ?? value.statusCode);
 return {
  name: typeof value.name === "string" ? value.name : cause?.name ?? "",
  message: (typeof value.message === "string" ? value.message : "") + (cause?.message ? " " + cause.message : ""),
  status: Number.isFinite(numericStatus) ? numericStatus : cause?.status ?? null,
  code: typeof value.code === "string" ? value.code : cause?.code ?? "",
 };
}

/** Stable, content-free failure taxonomy for aggregate telemetry. */
export function classifyTelemetryFailure(error: unknown, timedOut = false): TelemetryFailureKind {
 const fields = errorFields(error);
 const text = (fields.name + " " + fields.code + " " + fields.message).toLowerCase();
 if (timedOut) return "timeout";
 if (/max(?:imum)? output|output.?limit|visible[ -]output|length limit|stop reason length/.test(text)) return "output-limit";
 if (/timeout|timed out|watchdog|deadline/.test(text)) return "timeout";
 if (fields.name.toLowerCase() === "verificationgateerror") return "verification";
 if (fields.name.toLowerCase() === "yieldgateerror") return "yield";
 if (/budgetexceeded|modelcapacityerror|token budget|call budget|latency budget/.test(text)) return "budget";
 if (fields.status === 429 || /rate.?limit|too many requests|quota/.test(text)) return "rate-limit";
 if (fields.status === 401 || fields.status === 403 || /unauthori[sz]ed|authentication|api.?key|credential/.test(text)) return "authentication";
 if (/abort|cancel/.test(text)) return "cancelled";
 if (/native compaction|persist|write|rename|filesystem|sqlite|database/.test(text)) return "persistence";
 if (/verificationgateerror|verification gate|verification.*(?:gap|summary)/.test(text)) return "verification";
 if (/invalid|validation|schema|malformed|required/.test(text)) return "validation";
 if ((fields.status != null && fields.status >= 500) || /provider|api error|stream|network|fetch failed|socket/.test(text)) return "provider";
 return "internal";
}

function median(values: number[]): number | null {
 if (!values.length) return null;
 const sorted = [...values].sort((a, b) => a - b);
 const middle = Math.floor(sorted.length / 2);
 return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/**
 * Cohort evidence rules:
 *   - applied/success cohorts contain only host-confirmed applies;
 *   - voluntary user cancellation is neutral (never a success or a failure);
 *   - real timeouts and provider failures stay counted;
 *   - discarded speculative preparation is not applied evidence.
 */
function neutralRun(entry: CompactMetricsEntry): boolean {
 return entry.status === "dry-run" || entry.status === "cancelled" || entry.status === "discarded"
  || (entry.status === "error" && entry.failureKind === "cancelled");
}

function safeMetricLabel(value: unknown, fallback: string): string {
 if (typeof value !== "string" || !/^[\w./:@+-]{1,160}$/.test(value)) return fallback;
 return value;
}

export const TELEMETRY_FAILURE_KINDS: ReadonlySet<TelemetryFailureKind> = new Set([
 "cancelled", "timeout", "rate-limit", "authentication", "budget",
 "output-limit", "provider", "persistence", "validation", "verification", "yield", "internal",
]);

export function isTelemetryFailureKind(value: unknown): value is TelemetryFailureKind {
 return typeof value === "string" && TELEMETRY_FAILURE_KINDS.has(value as TelemetryFailureKind);
}

function finiteNumber(value: number | undefined): value is number {
 return typeof value === "number" && Number.isFinite(value);
}

export function buildPreparationStats(

 entries: readonly CompactMetricsEntry[],
): PreparationPolicyStats {
 const prepared = entries.filter(entry => entry.preparation === "background");
 const used = prepared.filter(entry => entry.status === "success");
 const discarded = prepared.filter(entry => entry.status === "discarded");
 const other = prepared.filter(entry =>
  entry.status !== "success" && entry.status !== "discarded" && !neutralRun(entry));
 const discardReasons: Partial<Record<PreparationDiscardReason, number>> = {};
 const cost = { calls: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
 for (const entry of discarded) {
  if (typeof entry.preparationDiscardReason === "string") {
   discardReasons[entry.preparationDiscardReason] =
    (discardReasons[entry.preparationDiscardReason] ?? 0) + 1;
  }
  cost.calls += Math.max(0, entry.totalCalls ?? 0);
  cost.inputTokens += Math.max(0, entry.totalInput ?? 0);
  cost.cacheReadTokens += Math.max(0, entry.totalCacheHit ?? 0);
  cost.cacheWriteTokens += Math.max(0, entry.totalCacheWrite ?? 0);
  cost.outputTokens += Math.max(0, entry.totalOutput ?? 0);
 }
 const resolvable = used.length + discarded.length;
 return {
  preparedRuns: prepared.length,
  usedRuns: used.length,
  discardedRuns: discarded.length,
  otherOutcomes: other.length,
  discardReasons,
  medianReadyMs: median(prepared.map(entry => entry.preparationReadyMs).filter(finiteNumber)),
  medianWaitMs: median(prepared.map(entry => entry.preparationWaitMs).filter(finiteNumber)),
  reuseRate: resolvable ? used.length / resolvable : null,
  discardedCost: cost,
 };
}

export function buildQualityProvenanceStats(
 entries: readonly CompactMetricsEntry[],
): QualityProvenanceStats {
 const v2 = entries.filter(entry => entry.metricsSchemaVersion === 2);
 const final = v2.map(entry => entry.verificationScore).filter(finiteNumber);
 const initial = v2.map(entry => entry.initialVerificationScore).filter(finiteNumber);
 const gains = v2.flatMap(entry => finiteNumber(entry.verificationScore) && finiteNumber(entry.initialVerificationScore)
  ? [entry.verificationScore - entry.initialVerificationScore] : []);
 const mean = (values: number[]) =>
  values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
 return {
  measuredRuns: final.length,
  avgInitialQuality: mean(initial),
  avgRepairGain: mean(gains),
  deterministicPatchRuns: v2.filter(entry => (entry.deterministicPatchCount ?? 0) > 0).length,
  llmPatchRuns: v2.filter(entry => entry.llmPatched).length,
  qualityFloorRuns: v2.filter(entry => entry.qualityFloorUsed).length,
 };
}

export function buildPrivacySafeTelemetry(
 entries: readonly CompactMetricsEntry[],
): PrivacySafeTelemetry {
 const groups = new Map<string, {
  version: string; channel: PrivacySafeTelemetryAggregate["channel"]; provider: string; model: string;
  runs: number; successes: number; quality: number; qualityRuns: number;
  latency: number; input: number; cacheRead: number; cacheWrite: number; output: number;
 }>();
 const failures: Partial<Record<TelemetryFailureKind, number>> = {};
 for (const entry of entries) {
  const version = safeMetricLabel(entry.version, "legacy");
  const channel = entry.releaseChannel === "canary" ? "canary"
   : entry.releaseChannel === "stable" ? "stable" : "unknown";
  const provider = safeMetricLabel(entry.provider, "unknown");
  const rawModel = safeMetricLabel(entry.model, "unknown");
  const model = rawModel.startsWith(provider + "/") ? rawModel.slice(provider.length + 1) : rawModel;
  const key = [version, channel, provider, model].join("\u0000");
  const group = groups.get(key) ?? {
   version, channel, provider, model, runs: 0, successes: 0,
   quality: 0, qualityRuns: 0, latency: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0,
  };
  group.runs++;
  if (entry.status === "success") group.successes++;
  if (entry.metricsSchemaVersion === 2 && typeof entry.verificationScore === "number") {
   group.quality += entry.verificationScore;
   group.qualityRuns++;
  }
  group.latency += entry.avgLatency;
  group.input += entry.totalInput;
  group.cacheRead += entry.totalCacheHit;
  group.cacheWrite += entry.totalCacheWrite ?? 0;
  group.output += entry.totalOutput;
  groups.set(key, group);
  if (isTelemetryFailureKind(entry.failureKind)) {
   failures[entry.failureKind] = (failures[entry.failureKind] ?? 0) + 1;
  }
 }
 const aggregates = [...groups.values()].map(group => ({
  version: group.version,
  channel: group.channel,
  provider: group.provider,
  model: group.model,
  runs: group.runs,
  successes: group.successes,
  avgQuality: group.qualityRuns ? Math.round(group.quality / group.qualityRuns * 10) / 10 : null,
  avgLatencyMs: group.runs ? Math.round(group.latency / group.runs) : 0,
  inputTokens: group.input,
  cacheReadTokens: group.cacheRead,
  cacheWriteTokens: group.cacheWrite,
  outputTokens: group.output,
 })).sort((a, b) => b.runs - a.runs || a.version.localeCompare(b.version));
 return {
  generatedAt: new Date().toISOString(),
  totalRuns: entries.length,
  aggregates,
  failures,
  preparation: buildPreparationStats(entries),
  qualityProvenance: buildQualityProvenanceStats(entries),
  privacy: "aggregate-only; no session ids, project ids, prompts, summaries, paths, or error text",
 };
}

export function formatPrivacySafeTelemetry(report: PrivacySafeTelemetry): string {
 const lines = [
  "# Smart Compact Telemetry", "",
  "Privacy: " + report.privacy + ".", "",
  "| Version | Channel | Provider/model | Runs | Applied | Quality | Latency | Input | Cache R/W | Output |",
  "|---|---|---|---:|---:|---:|---:|---:|---:|---:|",
 ];
 for (const item of report.aggregates) {
  lines.push("| " + item.version + " | " + item.channel + " | " + item.provider + "/" + item.model +
   " | " + item.runs + " | " + item.successes + "/" + item.runs + " | " +
   (item.avgQuality == null ? "n/a" : item.avgQuality.toFixed(1)) + " | " + item.avgLatencyMs +
   "ms | " + item.inputTokens + " | " + item.cacheReadTokens + "/" + item.cacheWriteTokens +
   " | " + item.outputTokens + " |");
 }
 const failureText = Object.entries(report.failures).map(([kind, count]) => kind + "=" + count).join(", ");
 lines.push("", "Failures: " + (failureText || "none classified"));
 const prep = report.preparation;
 if (prep.preparedRuns > 0) {
  const reasons = Object.entries(prep.discardReasons).map(([kind, count]) => kind + "=" + count).join(", ");
  lines.push(
   "",
   "## Preparation policy",
   "",
   "Prepared " + prep.preparedRuns + " | used " + prep.usedRuns + " | discarded " + prep.discardedRuns
   + (prep.otherOutcomes ? " | failed " + prep.otherOutcomes : ""),
   "Reuse rate: " + (prep.reuseRate == null ? "n/a" : Math.round(prep.reuseRate * 100) + "%")
   + " | median ready " + (prep.medianReadyMs ?? "n/a") + "ms"
   + " | median wait " + (prep.medianWaitMs ?? "n/a") + "ms",
   "Discard reasons: " + (reasons || "none"),
   "Discarded spend (counted once, never applied evidence): " + prep.discardedCost.calls + " calls, "
   + prep.discardedCost.inputTokens + "t in, " + prep.discardedCost.cacheReadTokens + "t cache read, "
   + prep.discardedCost.cacheWriteTokens + "t cache write, " + prep.discardedCost.outputTokens + "t out",
  );
 }
 const provenance = report.qualityProvenance;
 lines.push(
  "",
  "Quality provenance: measured " + provenance.measuredRuns
  + " | initial avg " + (provenance.avgInitialQuality == null ? "n/a" : provenance.avgInitialQuality.toFixed(1))
  + " | repair gain " + (provenance.avgRepairGain == null ? "n/a" : provenance.avgRepairGain.toFixed(1))
  + " | deterministic " + provenance.deterministicPatchRuns
  + " | LLM " + provenance.llmPatchRuns
  + " | quality-floor " + provenance.qualityFloorRuns,
 );
 return lines.join("\n");
}
