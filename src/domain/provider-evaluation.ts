import type {
  LLMCallMetric, ProviderRouteMetric, ProviderRouteStage,
} from "../../packages/shared/src/types.ts";

export function providerStage(phase: LLMCallMetric["phase"]): ProviderRouteStage {
  if (phase === "patch") return "verify";
  if (phase === "probe" || phase.startsWith("explore")) return "explore";
  return "synthesize";
}

/** Collapse per-call telemetry into one route row per stage/provider/model. */
export function aggregateProviderRoutes(metrics: readonly LLMCallMetric[]): ProviderRouteMetric[] {
  const groups = new Map<string, {
    stage: ProviderRouteStage; provider: string; model: string; calls: number;
    successes: number; latency: number; input: number; cacheRead: number; cacheWrite: number;
    output: number; failures: NonNullable<ProviderRouteMetric["failures"]>;
    estimatedCalls: number; reportedCalls: number; subscriptionCalls: number; apiCalls: number;
  }>();
  for (const metric of metrics) {
    const stage = providerStage(metric.phase);
    const provider = metric.provider ?? "unknown";
    const key = stage + "\u0000" + provider + "\u0000" + metric.model;
    const group = groups.get(key) ?? {
      stage, provider, model: metric.model, calls: 0, successes: 0,
      latency: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, failures: {},
      estimatedCalls: 0, reportedCalls: 0, subscriptionCalls: 0, apiCalls: 0,
    };
    group.calls++;
    if (metric.success) group.successes++;
    else if (metric.failureKind) group.failures[metric.failureKind] = (group.failures[metric.failureKind] ?? 0) + 1;
    group.latency += Math.max(0, metric.latencyMs);
    group.input += Math.max(0, metric.inputTokens);
    group.cacheRead += Math.max(0, metric.cacheHitTokens);
    group.cacheWrite += Math.max(0, metric.cacheWriteTokens ?? 0);
    group.output += Math.max(0, metric.outputTokens);
    if (metric.usageEstimated === true) group.estimatedCalls++;
    else if (metric.usageEstimated === false) group.reportedCalls++;
    if (metric.billing === "subscription") group.subscriptionCalls++;
    else if (metric.billing === "api") group.apiCalls++;
    groups.set(key, group);
  }
  return [...groups.values()].map(group => {
    const usageBasis: ProviderRouteMetric["usageBasis"] = group.estimatedCalls > 0
      ? "estimated"
      : group.calls > 0 && group.reportedCalls === group.calls ? "reported" : undefined;
    const billing: ProviderRouteMetric["billing"] = group.subscriptionCalls > 0
      ? "subscription"
      : group.calls > 0 && group.apiCalls === group.calls ? "api" : undefined;
    return {
      stage: group.stage,
      provider: group.provider,
      model: group.model,
      calls: group.calls,
      successes: group.successes,
      ...(Object.keys(group.failures).length ? { failures: group.failures } : {}),
      avgLatencyMs: group.calls ? Math.round(group.latency / group.calls) : 0,
      inputTokens: group.input,
      ...(group.cacheRead > 0 ? { cacheReadTokens: group.cacheRead } : {}),
      ...(group.cacheWrite > 0 ? { cacheWriteTokens: group.cacheWrite } : {}),
      outputTokens: group.output,
      // Unknown basis stays absent; never guess "reported".
      ...(usageBasis ? { usageBasis } : {}),
      ...(billing ? { billing } : {}),
    };
  });
}
