import type { Api, Context, Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CompactConfig, CompactionMode, LlmMessage, LoopOverride } from "../../../shared/src/types.ts";
import { modelRequestCapacityReason } from "../domain/model-capacity.ts";
import { SecretScrubber } from "../../../shared/src/domain/scrub.ts";
import { createProductionServices } from "../infra/services.ts";
import { isUnresolvedSessionId, resolveSessionId } from "../../../shared/src/infra/session-identity.ts";
import { scrubLlmMessages } from "../infra/ai-messages.ts";
import { estimateTokens, outputCeiling } from "../../../shared/src/utils/tokens.ts";
import { collectToolEvidence, type ToolEvidence } from "../utils/extraction.ts";
import { pruneRedundant } from "../utils/pruning.ts";
import { getPreviousCompactionContext } from "../utils/helpers.ts";
import { findModelById, resolveModels } from "./model-routing.ts";
import { planManualPreflight, prepareManualPreflightContext, preparePreflightProfile } from "./preflight.ts";
import { blockSinglePassLimit, effectiveBudget, MODE_POLICIES, resolveCallBudget, resolveMode } from "./mode-policy.ts";
import { recoverSourceMessages } from "./steps/recover.ts";
import { loadInputContinuity } from "./steps/extract.ts";
import { mapBatchInput, scanWindow } from "../engine/scan-window.ts";
import { branchAnchors } from "../../../shared/src/app/navigation-data.ts";
import { mapContext, projectedReducerInput, promptContext, REDUCER_PROMPT, renderReducerInput } from "../engine/reduce.ts";
import { emptyBlock, importLegacyState, MAP_NOTE_MAX_TOKENS } from "../engine/block.ts";
import { applyIssueOverrides, applyObserved, findBase, tryDirectPair } from "../engine/run.ts";

export interface ModelEligibility {
 selectable: boolean;
 reason?: string;
 /** Summary stage: planned summary request count (1 = single pass). */
 requests?: number;
 /** Summary stage: estimated input tokens of the largest planned request. */
 largestRequestTokens?: number;
}

type PlannedRequest = { context: Context; maxTokens: number };
type EngineRequests = Array<{ phase: string; request: PlannedRequest }>;

export type ModelFeasibility = (
 model: Model<Api>, stage: "summary" | "segmentation", mode?: CompactionMode,
) => ModelEligibility;

interface PreparedPrefix {
 entryIds: string[];
 messages: LlmMessage[];
 toolEvidence: ToolEvidence;
 loopOverrides: LoopOverride[];
}

/**
 * Read the branch/source log once, then lazily inspect the real planned requests.
 * No auth resolution, metrics, cache writes, migrations, or memory-backend calls.
 * Recreate after a branch/config/mode change. Generated follow-ups are unknowable
 * here; trackedComplete revalidates every concrete request before dispatch.
 */
export async function createModelFeasibilityResolver(
 ctx: ExtensionContext,
 config: CompactConfig,
 requestedMode: CompactionMode = config.mode,
 steering: { focus?: string; userNote?: string } = {},
): Promise<ModelFeasibility> {
 const sessionId = resolveSessionId(ctx);
 const selectedSummary = resolveModels(ctx, ctx.model, config).sumModel;
 if (isUnresolvedSessionId(sessionId) || !selectedSummary) {
  return () => ({ selectable: false, reason: "A session and a locally configured model are required before request sizes can be checked." });
 }
 const services = createProductionServices({ scrubber: new SecretScrubber(config.scrubSecrets, config.scrubPii) });
 const shared = prepareManualPreflightContext(ctx, selectedSummary, services.tokenCalibration);
 const recovered = recoverSourceMessages(shared.msgs);
 const previousCompaction = services.scrubber.scrubText(getPreviousCompactionContext(shared.branch)).value;
 const prefixes = new Map<number, PreparedPrefix>();

 function prefix(keepFrom: number): PreparedPrefix {
  const existing = prefixes.get(keepFrom);
  if (existing) return existing;
  const currentEntryIds = shared.msgs.slice(0, keepFrom).map(entry => entry.id);
  const ids = new Set(currentEntryIds);
  const source = recovered.filter(item => ids.has(item.entryId));
  const pruning = pruneRedundant(source.map(item => item.message));
  const currentKeptEntryIds = pruning.keptIndices.map(index => source[index].entryId);
  const messages = scrubLlmMessages(pruning.messages, services.scrubber);
  const toolEvidence = collectToolEvidence(messages);
  const { loopOverrides } = loadInputContinuity({
   cwd: ctx.cwd, branch: shared.branch, sessionId,
  }, toolEvidence.fileOps);
  const prepared = { messages, entryIds: currentKeptEntryIds, toolEvidence, loopOverrides };
  prefixes.set(keepFrom, prepared);
  return prepared;
 }

 function preparePlan(model: Model<Api>, modePreference: CompactionMode) {
  const initialMode = resolveMode(modePreference, shared.contextPercent);
  const prepared = preparePreflightProfile({ summaryModel: model, mode: initialMode, tokenCalibration: services.tokenCalibration, config });
  const window = planManualPreflight(shared, initialMode, prepared);
  const data = prefix(window?.keepFrom ?? 0);
  return { initialMode, prepared, data };
 }

 /** The block engine's requests: one map call per batch (none for a single batch) and the reducer on the base block. */
 const configuredMap = config.segmentationModel ? findModelById(ctx, config.segmentationModel) : undefined;
 const enginePlans = new Map<string, { maps: EngineRequests; reducer?: EngineRequests[number] }>();
 function enginePlan(model: Model<Api>, mapModel: Model<Api>, modePreference: CompactionMode): { maps: EngineRequests; reducer?: EngineRequests[number] } {
  const key = JSON.stringify([
   model.provider, model.id, model.contextWindow, model.maxTokens, model.reasoning,
   mapModel.provider, mapModel.id, mapModel.contextWindow, mapModel.maxTokens, mapModel.reasoning, modePreference,
  ]);
  const existing = enginePlans.get(key);
  if (existing) return existing;
  const { initialMode, prepared, data } = preparePlan(model, modePreference);
  if (!data.messages.length) return { maps: [] };
  const { profileCfg } = prepared;
  const callCap = resolveCallBudget(config.maxLlmCalls, initialMode, undefined, config.autoTrigger);
  const anchors = config.contextNavigationEnabled ? branchAnchors(shared.branch).map(anchor => anchor.id + " " + anchor.name) : [];
  const scan = scanWindow({ messages: data.messages, toolEvidence: data.toolEvidence, entryIds: data.entryIds, branch: shared.branch, navigationEnabled: config.contextNavigationEnabled, batchMaxTokens: profileCfg.batchMaxTokens, maxMaps: Math.max(1, callCap - 1), estimator: shared.readerEstimator, scrubText: (text) => text });
  const found = findBase(shared.branch);
  const base = found.base ?? emptyBlock();
  const next = { ...base, gen: base.gen + 1, notes: [], entries: base.entries.map(entry => ({ ...entry, ev: [...entry.ev] })) };
  const block = found.legacy ? importLegacyState(next, found.legacy, profileCfg.summaryBudgetTokens) : next;
  const { pinned } = applyIssueOverrides(block, data.loopOverrides);
  applyObserved(block, scan, pinned, data.entryIds);
  const fields = {
   block, literals: scan.literals, facts: scan.promptFacts, quotes: scan.quotes, prose: found.baseIsNewest ? "" : previousCompaction,
   lastUserMessage: scan.quotes.findLast((quote) => quote.origin === "user")?.text ?? null,
   focus: steering.focus ?? null, userNote: steering.userNote ?? null, budgetTokens: profileCfg.summaryBudgetTokens, pinned,
  };
  const direct = tryDirectPair(scan, fields, { summaryModel: model, mapModel, singlePassMaxTokens: blockSinglePassLimit(MODE_POLICIES[initialMode].profile, profileCfg) },
   { llmMessages: data.messages, readerEstimator: shared.readerEstimator, services }, effectiveBudget(config.maxLlmInputTokens, MODE_POLICIES[initialMode].maxInputTokens));
  const maps: EngineRequests = scan.batches.length > 1 ? scan.batches.map((batch, index) => ({
   phase: "Map batch " + (index + 1) + "/" + scan.batches.length,
   request: { context: mapContext(batch, scan.promptFacts, anchors), maxTokens: outputCeiling(mapModel, MAP_NOTE_MAX_TOKENS) },
  })) : [];
  // Map notes are not generated yet. A single batch goes to the reducer verbatim.
  const input = direct?.input ?? (maps.length ? projectedReducerInput(fields, maps.length)
   : renderReducerInput({ ...fields, direct: true, notes: [mapBatchInput(scan.batches[0])] }));
  const reducer = { phase: "Reducer", request: { context: promptContext(REDUCER_PROMPT, input), maxTokens: outputCeiling(model, profileCfg.summaryBudgetTokens) } };
  const current = { maps, reducer };
  enginePlans.set(key, current);
  return current;
 }
 function checkRequests(model: Model<Api>, requests: EngineRequests) {
  const facts = { requests: requests.length, largestRequestTokens: 0 };
  for (const item of requests) {
   const checked = capacity(model, item.phase, item.request);
   facts.largestRequestTokens = Math.max(facts.largestRequestTokens, checked.input);
   if (!checked.selectable) return { ...checked, ...facts };
  }
  return { selectable: true as const, ...facts };
 }

 function capacity(model: Model<Api>, phase: string, request: PlannedRequest): ModelEligibility & { input: number } {
  const safeRequest = services.scrubber.scrubValue(request.context).value;
  const input = estimateTokens(JSON.stringify(safeRequest), model.provider, model.id, services.tokenCalibration);
  const reason = modelRequestCapacityReason(model, input, request.maxTokens);
  return reason ? { selectable: false, reason: `${phase}: ${reason}`, input } : { selectable: true, input };
 }

 return (model, stage, modePreference = requestedMode) => {
  const invalid = modelRequestCapacityReason(model, 0, 0);
  if (invalid) return { selectable: false, reason: invalid };
  const summary = stage === "summary" ? model : selectedSummary;
  const map = stage === "segmentation" ? model : configuredMap ?? summary;
  const current = enginePlan(summary, map, modePreference);
  if (stage === "segmentation") return checkRequests(model, current.maps);
  const reducer = checkRequests(model, current.reducer ? [current.reducer] : []);
  // Inherited maps must also fit, but do not count as summary calls.
  if (reducer.selectable && !configuredMap && current.maps.length) {
   const maps = checkRequests(model, current.maps);
   if (!maps.selectable) return { ...reducer, selectable: false, reason: maps.reason };
  }
  return reducer;
 };
}
