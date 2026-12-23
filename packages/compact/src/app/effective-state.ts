import path from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AUTO_TRIGGER_TIMEOUT_CAP_MS, LARGE_CONTEXT_WINDOW_TOKENS, MIN_TOKEN_THRESHOLD, SETTLED_TRIGGER_COOLDOWN_MS } from "../../../shared/src/constants.ts";
import { isChatGptCodex } from "../infra/llm-client.ts";
import { home } from "../../../shared/src/infra/paths.ts";
import { isUnresolvedSessionId, resolveSessionId } from "../../../shared/src/infra/session-identity.ts";
import type { LoadedConfig } from "../../../shared/src/utils/config.ts";
import type { CompactConfig } from "../../../shared/src/types.ts";
import { recentSessionRuns, sessionSummaries } from "./session-summaries.ts";
import { deriveProjectIdFromCwd } from "../../../shared/src/utils/fingerprint.ts";
import { effectiveContextWindow } from "../../../shared/src/utils/tokens.ts";
import { contextPressure } from "./background-preparation.ts";
import { readerUsage } from "./context-usage.ts";
import { usageRefusesApplication, USAGE_UNCERTAIN } from "./pending-slot.ts";
import { adaptiveKeepTarget, MODE_POLICIES, resolveMode } from "./mode-policy.ts";
import type { SmartExtensions } from "../../../shared/src/app/extensions.ts";
import { resolveModels } from "./model-routing.ts";
import type { SmartCompactPolicySnapshot } from "./smart-compact-policy.ts";
import type { ResearchStats } from "./research-observation.ts";
import type { ModelFeasibility } from "./model-feasibility.ts";

export interface EffectiveRuntimeState {
  running: boolean;
  preparation: "idle" | "preparing" | "ready";
  paused: boolean;
  compactionReachable?: boolean;
  /** Host prompt-cache ledger lines for the current session, when attached. */
  cacheLedger?: string[];
  research?: ResearchStats;
}
export interface EffectiveReadiness {
  canCompact: boolean;
  blockers: string[];
  warnings: string[];
}

const hasCredentials = (available: Model<Api>[], model: Model<Api> | undefined): boolean =>
  Boolean(model && available.some(candidate => candidate.provider === model.provider && candidate.id === model.id));

/** Read-only local checks. Memory is optional and never blocks compaction. */
export async function describeReadiness(
  ctx: ExtensionContext,
  config: CompactConfig,
  runtime?: EffectiveRuntimeState,
  feasibility?: ModelFeasibility,
): Promise<EffectiveReadiness> {
  const blockers: string[] = [];
  const warnings: string[] = [];
  const available = ctx.modelRegistry.getAvailable();
  if (isUnresolvedSessionId(resolveSessionId(ctx))) blockers.push("Session identity is unavailable. Open or resume a Pi session first.");
  if (!ctx.model) blockers.push("Choose a chat model in Pi before compacting.");
  if (runtime?.paused) blockers.push("A context pivot is pending. Finish or cancel it before compacting.");
  if (runtime?.running) blockers.push("A compaction is already running. Wait for it to finish.");
  const { sumModel, segModel } = resolveModels(ctx, ctx.model, config);
  if (ctx.model && usageRefusesApplication(readerUsage(ctx))) blockers.push(USAGE_UNCERTAIN);
  const check = (run: "manual" | "automatic") => {
    if (!sumModel || !feasibility) return;
    const reducer = feasibility(sumModel, "summary", config.mode, run);
    if (reducer.selectable && config.segmentationModel && segModel) {
      const maps = feasibility(segModel, "segmentation", config.mode, run);
      if (!maps.selectable) return maps;
    }
    return reducer;
  };
  const capacity = check("manual");
  const ready = hasCredentials(available, sumModel) && capacity?.selectable !== false;
  if (!ready) {
    if (!available.length) blockers.push("No model credentials are available. Use /login or configure a provider API key.");
    else if (capacity?.selectable === false) blockers.push("Summary model: " + (capacity.reason ?? "the planned request does not fit").replace(/[.\s]+$/, "") + ". Choose another model in Models.");
    else blockers.push("The summary model has no credentials. Choose an available model in /smart-compact settings.");
  }
  if (ready) warnings.push("Request sizes are locally estimated; generated follow-up requests are checked again before dispatch.");
  if (ready && config.autoTrigger) {
    const automatic = check("automatic");
    if (automatic && !automatic.selectable) warnings.push("Automatic compaction cannot fit the current requests: " + automatic.reason + ". Manual compaction fits.");
  }
  if (config.autoTrigger && config.autoTriggerStrategy === "native-hook") {
    warnings.push("Automatic compaction runs only when Pi starts it; PSC cannot check whether Pi automatic compaction is on. In Settings, choose Start when \"When idle\" to run independently.");
  }
  const window = ctx.model?.contextWindow;
  if (config.autoTrigger && typeof window === "number" && Number.isFinite(window) && window > LARGE_CONTEXT_WINDOW_TOKENS
    && effectiveContextWindow(ctx.model, config) === window) {
    warnings.push("Model window " + window.toLocaleString("en-US") + " tokens; maxContextTokens is off, so automatic compaction waits for "
      + config.minContextPercent + "% of the full window. Set maxContextTokens to trigger earlier.");
  }
  return { canCompact: blockers.length === 0, blockers, warnings };
}


function label(value: unknown): string {
  return typeof value === "string" ? value.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 200) : "unknown";
}

function displayPath(file: string): string {
  const prefix = home() + path.sep;
  return label(file.startsWith(prefix) ? "~/" + file.slice(prefix.length) : file);
}


/** Local evidence, not a connectivity/authentication probe; never acquire a lease or create a store. */
export async function describeEffectiveState(
  ctx: ExtensionContext,
  config: LoadedConfig,
  policy: SmartCompactPolicySnapshot,
  runtime?: EffectiveRuntimeState,
  memory?: SmartExtensions["memory"],
): Promise<string> {
  const available = ctx.modelRegistry.getAvailable();
  const { sumModel, segModel } = resolveModels(ctx, ctx.model, config);
  const route = (name: string, model: Model<Api> | undefined, configured: string | null = null): string => {
    if (!model) return name + ": unavailable";
    const effective = model.provider + "/" + model.id;
    return name + ": " + label(effective) + (hasCredentials(available, model) ? " (credentials present, not verified)" : " (credentials unavailable)")
      + (configured && configured !== effective ? "; configured " + label(configured) + " not found, using fallback" : "");
  };
  const sessionId = resolveSessionId(ctx);
  const lines = ["Effective state — local evidence only", route("Reader", ctx.model)];
  lines.push(route("Summary", sumModel, config.summaryModel), route("Map", segModel, config.segmentationModel));
  const codex = [sumModel, segModel].some(model => model && isChatGptCodex(model));
  lines.push(codex
    ? "Summary output: ChatGPT/Codex has no provider hard cap; watchdog auto (15–90 s) is client-side only"
    : "Summary output: maxTokens requested; wire/provider enforcement is not verified here");
  const reasons: string[] = [];
  if (!policy.autoTrigger) reasons.push(config.autoTrigger ? "disabled by branch policy" : "disabled in configuration");
  if (isUnresolvedSessionId(sessionId)) reasons.push("session identity unavailable");
  if (!ctx.model) reasons.push("reader unavailable");
  if (!available.length) reasons.push("no model credentials available; use /login or a provider API key");
  if (runtime?.paused) reasons.push("context pivot pending");
  if (runtime?.running) reasons.push("compaction already running");
  const hostDriven = config.autoTriggerStrategy === "native-hook";
  lines.push("PSC auto: " + (policy.autoTrigger ? "on" : "off") + " · " + config.autoTriggerStrategy
    + (reasons.length ? " — " + reasons.join("; ")
      : hostDriven ? " — host-driven: acts only when Pi's own auto-compaction fires (threshold or overflow)"
        : " — PSC starts compaction when idle, subject to pressure and cooldown gates; Pi's auto-compaction setting is not needed"));
  // Pi exposes no public read of its compaction setting; only the hook event proves it fired.
  if (policy.autoTrigger && hostDriven) {
    lines.push("Pi auto-compaction: unknown — extensions cannot read Pi's compaction setting; if it is off, nothing compacts automatically. Start when \"When idle\" works without it.");
  }
  lines.push("Agent tool: " + (policy.agentToolEnabled ? "exposed" : "not exposed") + " (policy " + policy.agentToolAccess + ")");
  if (ctx.model && !ctx.model.promptCache) lines.push("Reader prompt-cache lifetime: not declared; host cache warming cannot schedule from this metadata. No cache savings are assumed.");
  const pressure = contextPressure(ctx, config);
  const window = pressure.modelWindow;
  const gateWindow = pressure.policyWindow;
  const tokens = pressure.tokens;
  if (typeof window === "number" && Number.isFinite(window) && window > 0 && gateWindow !== null) {
    if (config.mode === "auto" && pressure.readerPercent !== null) {
      const mode = resolveMode(config.mode, pressure.readerPercent);
      const profile = config.profiles[MODE_POLICIES[mode].profile];
      const manualTarget = adaptiveKeepTarget(profile.keepRecentTokens, window);
      lines.push("Mode: auto → " + mode + " · " + profile.summaryBudgetTokens.toLocaleString("en-US")
        + " summary / " + profile.keepRecentTokens.toLocaleString("en-US") + " recent tokens (profile presets; actual retention varies)"
        + (manualTarget === profile.keepRecentTokens ? "" : " · manual target: " + Math.ceil(manualTarget).toLocaleString("en-US") + " recent tokens"));
    }
    const gates = { startTokens: pressure.cleanupTokens!, applyTokens: pressure.compactionTokens! };
    lines.push("Cleanup gate: ≥" + gates.startTokens.toLocaleString("en-US") + " tokens; policy usage "
      + (pressure.percent === null ? "unknown" : pressure.percent.toFixed(1) + "%"));
    const apply = Math.ceil(Math.max(MIN_TOKEN_THRESHOLD, gates.applyTokens)).toLocaleString("en-US");
    const gate = " (" + config.minContextPercent + "% of " + (gateWindow < window ? "maxContextTokens " : "window ")
      + gateWindow.toLocaleString("en-US") + ", floor " + MIN_TOKEN_THRESHOLD.toLocaleString("en-US") + ")";
    lines.push("Context: " + (typeof tokens === "number" && Number.isFinite(tokens) ? Math.ceil(tokens).toLocaleString("en-US") : "unknown")
      + "/" + window.toLocaleString("en-US") + " tokens; " + (!policy.autoTrigger ? "automatic compaction off"
        : hostDriven ? "Pi decides when; PSC replaces Pi's threshold summary only ≥" + apply + gate + ", overflow skips the % gate"
          : "PSC starts ≥" + apply + gate));
    if (policy.autoTrigger && config.autoTriggerStrategy === "background") {
      lines.push(gates.startTokens < gates.applyTokens
        ? "Prepare window: ≥" + Math.ceil(gates.startTokens).toLocaleString("en-US") + " and <" + Math.ceil(gates.applyTokens).toLocaleString("en-US") + " tokens"
        : "Prepare window: unavailable under the current window/thresholds");
    }
  } else lines.push("Context/apply gates: unavailable without a valid reader window");
  lines.push("Runtime: " + (runtime ? (runtime.running ? "running" : "idle") + "; preparation " + runtime.preparation : "not attached")
    + "; candidate reuse is revalidated at apply");
  if (runtime?.cacheLedger?.length) lines.push(...runtime.cacheLedger);
  // Outside the TUI a status report can be saved as a transcript receipt.
  const research = runtime?.research;
  if (research && ctx.hasUI && ctx.mode === "tui") {
    lines.push(`Research wrap-up observations (this session since load/reset, ≥84% of model window): `
      + `${research.eligible} eligible checkpoints; ${research.continued} next-turn contexts; `
      + `${research.rewinds} confirmed rewinds, ${research.compactions} applied compactions; `
      + `${research.laterTurns} later completed turns across those closed cases.`);
  }
  lines.push("Auto limits: " + Math.min(config.autoTriggerTimeoutMs, AUTO_TRIGGER_TIMEOUT_CAP_MS) / 1_000
    + " s timeout; " + SETTLED_TRIGGER_COOLDOWN_MS / 60_000 + " min cooldown; " + config.pendingTtlMs / 60_000 + " min preparation TTL");
  const backgroundHygiene = policy.autoTrigger && config.autoTriggerStrategy === "background";
  lines.push("Context hygiene: " + (config.contextHygieneEnabled ? "on (pressure only, or once the prompt cache is cold; roomy warm history stays unchanged)"
    : backgroundHygiene ? "on (enabled by effective background strategy, pressure-gated)" : "off")
    + ((config.contextHygieneEnabled || backgroundHygiene) && config.toolLoading === "off" ? " — automatic trims inactive: agent tools are off, so archived output could not be read back" : ""));
  if (memory && config.memoryConfigError) lines.push("Memory unavailable: " + config.memoryConfigError);
  else if (memory) {
    const projectId = deriveProjectIdFromCwd(ctx.cwd);
    const store = memory.destination(config, projectId);
    lines.push("Memory selected: " + config.memoryBackend + (projectId ? " (project-bound)" : " — unavailable: no project scope"));
    if (store.dbPath) lines.push("Store: " + displayPath(store.dbPath));
    if (store.baseUrl) lines.push("Existing server: " + label(store.baseUrl) + "; bank " + label(store.bankId));
    if (config.memoryBackend === "hindsight") lines.push("Hindsight only: no Mnemopi access or local fallback; no server is installed.");
  }
  const sessionRuns = recentSessionRuns(sessionId);
  const last = sessionRuns.at(-1);
  lines.push(last ? "Last session record: " + label(last.ts) + " · " + label(last.status) + " · " + label(last.engine ?? last.method)
    : "Last session record: none in the recent local log");
  const summaries = sessionSummaries(ctx, sessionId, sessionRuns);
  if (summaries.text) lines.push(summaries.text + " (applied runs)");
  return lines.join("\n");
}
