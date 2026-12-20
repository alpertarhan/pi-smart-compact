/** Model selection and execution must price the same history, including overrides and surviving evidence. */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { CompactionState, ContinuityBlock, ContinuityScope, LoopOverride, OpenLoop } from "../../../shared/src/types.ts";
import type { SmartCompactServices } from "../infra/services.ts";
import { modelRequestCapacityReason } from "../domain/model-capacity.ts";
import { BLOCK_ENGINE_ID, VERSION } from "../../../shared/src/constants.ts";
import { estimateTokens, outputCeiling } from "../../../shared/src/utils/tokens.ts";
import { extractText } from "../utils/extraction.ts";
import { applyLoopOverrides, isCompactionStateRecord, loadScopedLoopOverrides } from "../utils/state.ts";
import { normalizeFactKey } from "../../../shared/src/utils/text.ts";
import { adoptBlock, decisionOrigin, emptyBlock, importLegacyState, isBlockRecord } from "./block.ts";
import { mapBatchInput, scanWindow, type ScanInput, type ScanResult } from "./scan-window.ts";
import { promptContext, REDUCER_FACT_CAP, REDUCER_PROMPT, renderReducerInput, type ReducerInput } from "./reduce.ts";

const NL = String.fromCharCode(10);
const NUL = String.fromCharCode(0);
type BranchEntry = { type?: unknown; details?: { engine?: unknown; block?: unknown; compactionState?: unknown } };
type LegacyState = Parameters<typeof importLegacyState>[1];

export interface PlanOptions extends Pick<ScanInput, "maxMaps" | "batchMaxTokens" | "navigationEnabled"> {
 summaryModel: Model<Api>;
 mapModel: Model<Api>;
 budgetTokens: number;
 singlePassMaxTokens: number;
 focus: string | null;
 userNote: string | null;
 summaryCredentialsUnavailable?: boolean;
}

interface WindowPlanInput extends Pick<ScanInput, "messages" | "entryIds" | "branch" | "toolEvidence"> {
 found: ReturnType<typeof findBase>;
 loopOverrides: readonly LoopOverride[];
 prose: string;
 readerEstimator: ScanInput["estimator"];
 services: Pick<SmartCompactServices, "scrubber" | "tokenCalibration">;
 options: PlanOptions;
 inputBudget: number;
}

function branchIdSet(branch: readonly unknown[]) {
 // An entry without an id is on no one's branch: it must not make an id-less anchor or evidence id count as present.
 return new Set((branch as readonly { id?: string }[]).map(entry => typeof entry?.id === "string" ? entry.id : null));
}

export function planWindow(input: WindowPlanInput) {
 const { found, branch, messages, entryIds, toolEvidence, loopOverrides, prose, readerEstimator, services, options } = input;
 const base = found.base ?? emptyBlock();
 // This generation: the base plus one; a legacy state lands on it before any model call.
 const block: ContinuityBlock = {
  ...base, gen: base.gen + 1, notes: [],
  entries: base.entries.map((entry) => ({ ...entry })),
  recent: base.recent?.map((item) => ({ ...item })),
 };
 // Ids the branch still contains: evidence and anchors that left the path are dropped, never refused (4.5).
 const branchIds = branchIdSet(branch);
 let danglingEv = 0;
 for (const entry of block.entries) {
  const kept = entry.ev.filter((id) => branchIds.has(id));
  danglingEv += entry.ev.length - kept.length;
  entry.ev = kept;
  if (entry.wholeTurnId && !kept.includes(entry.wholeTurnId)) delete entry.wholeTurnId;
 }
 const imported = found.legacy ? importLegacyState(block, found.legacy, options.budgetTokens) : block;
 const scrub = (text: string) => services.scrubber.scrubText(text).value;
 const scan = scanWindow({
  messages, toolEvidence, entryIds, branch, navigationEnabled: options.navigationEnabled,
  batchMaxTokens: options.batchMaxTokens, maxMaps: options.maxMaps,
  estimator: readerEstimator, scrubText: scrub,
 });
 const { pinned, priorities } = applyIssueOverrides(imported, loopOverrides);
 const observed = applyObserved(imported, scan, pinned, entryIds);
 const lastUserIndex = scan.steering.findLast((candidate) => candidate.origin === "user")?.m;
 const fields = {
  block: imported, literals: scan.literals, facts: scan.promptFacts, prose: found.baseIsNewest ? "" : prose, quotes: scan.quotes,
  lastUserMessage: lastUserIndex === undefined ? null : extractText(messages[lastUserIndex].content),
  focus: options.focus, userNote: options.userNote, budgetTokens: options.budgetTokens, pinned,
 };
 const direct = options.summaryCredentialsUnavailable ? undefined : tryDirectPair(scan, fields, input);
 return { block: imported, branchIds, danglingEv, scan, pinned, priorities, observed, fields, direct, scrub };
}

/** The base: the latest compaction entry on this branch whose details carry a readable block, the newest legacy entry after it for import, and how many block entries newer than the base were passed over. */
export function findBase(branch: readonly unknown[]): { base: ContinuityBlock | null; baseEntryId: string | null; legacy: LegacyState | null; baseIsNewest: boolean; basesSkipped: number } {
 let base: ContinuityBlock | null = null;
 let legacy: LegacyState | null = null;
 let newest = -1;
 let baseAt = -1;
 let baseEntryId: string | null = null;
 let basesSkipped = 0;
 for (let i = branch.length - 1; i >= 0; i--) {
  const entry = branch[i] as BranchEntry | null;
  if (!entry || entry.type !== "compaction") continue;
  if (newest < 0) newest = i;
  const details = entry.details;
  if (baseAt < 0 && details?.engine === BLOCK_ENGINE_ID) {
   // A block the engine cannot read is passed over and counted: a wrong rejection would cost every generation since.
   if (isBlockRecord(details.block)) {
    base = adoptBlock(details.block);
    baseAt = i;
    baseEntryId = (entry as { id?: string }).id ?? null;
    break;
   }
   basesSkipped++;
  }
  if (baseAt < 0 && !legacy && details && isCompactionStateRecord(details.compactionState)) legacy = details.compactionState;
 }
 // Rung 3 carries the newest entry's prose only when that entry is not the base (a legacy or foreign compaction is newer).
 return { base, baseEntryId, legacy, baseIsNewest: baseAt === newest, basesSkipped };
}

function applyIssueOverrides(block: ContinuityBlock, overrides: readonly LoopOverride[]) {
 const pinned = new Set<string>();
 const priorities = new Map<string, OpenLoop["priority"]>();
 if (!overrides.length) return { pinned, priorities };
 // rc.1 used positional ids. Remap those choices by summary, never by position.
 const byKey = new Map(overrides.filter(item => item?.summaryKey).map(item => [item.summaryKey, item]));
 for (const entry of block.entries) {
  if (entry.status !== "open") continue;
  const override = byKey.get(normalizeFactKey(entry.text));
  if (!override || (entry.kind !== "issue" && override.id !== entry.id)) continue;
  if (entry.kind === "issue" && override.status === "resolved") {
   entry.status = "closed";
   entry.closedGen = block.gen;
   entry.gen = block.gen;
   (block.notes ??= []).push("user dismissed " + entry.id);
   continue;
  }
  if (override.pinned === true) pinned.add(entry.id);
  if (override.priority) priorities.set(entry.id, override.priority);
 }
 return { pinned, priorities };
}

export function blockIssues(block: ContinuityBlock, priorities?: ReadonlyMap<string, OpenLoop["priority"]>): OpenLoop[] {
 return block.entries.filter(entry => entry.kind === "issue" && entry.status === "open")
  .map(entry => ({ id: entry.id, type: "follow-up", priority: priorities?.get(entry.id) ?? "normal", status: "open", summary: entry.text, files: [] }));
}

/** Read-only projection for legacy consumers. A newer legacy boundary wins even after a downgrade. */
export function branchBlockState(
 branch: readonly unknown[],
 scope?: Pick<ContinuityScope, "projectId" | "sessionId" | "branchAncestryIds">,
): CompactionState | null {
 const { base, legacy } = findBase(branch);
 if (!base || legacy) return null;
 const open = base.entries.filter(entry => entry.status === "open").reverse();
 let branchIds: Set<string | null> | undefined;
 const loops = blockIssues(base);
 const overrides = scope && loops.length ? loadScopedLoopOverrides(scope, scope.branchAncestryIds) : null;
 return {
  goal: base.goal, openLoops: overrides?.length ? applyLoopOverrides(loops, overrides) : loops,
  constraints: open.filter(entry => entry.kind === "constraint" && entry.origin === "user")
   .map(entry => ({ id: entry.id, text: entry.text, category: "requirement", confidence: 1, origin: "human" })),
  decisions: open.filter(entry => entry.kind === "decision" && entry.origin !== "peer")
   .map(entry => {
    let origin = decisionOrigin(entry);
    if (origin === "user" && entry.wholeTurnId) {
     branchIds ??= branchIdSet(branch);
     if (!branchIds.has(entry.wholeTurnId)) origin = undefined;
    }
    return { id: entry.id, summary: entry.text, type: "implicit", origin };
   }),
  modifiedFiles: [], readFiles: [], deletedFiles: [], unresolvedErrors: [], resolvedErrors: [],
  topics: [], nextActions: [], criticalContext: [], sessionType: "discussion", compactionVersion: VERSION,
 };
}

/**
 * Code ops before the reducer (spec 4.3): close an open issue whose error is
 * closed in this window or whose command passed; reopen a tombstone of the
 * previous generation whose problem this window shows again.
 */
export function applyObserved(block: ContinuityBlock, scan: ScanResult, pinned: ReadonlySet<string>, entryIds: readonly (string | null)[] = []): { autoClosed: number; reopened: number } {
 let autoClosed = 0;
 let reopened = 0;
 for (const entry of block.entries) {
  const sig = entry.sig;
  if (entry.kind !== "issue" || !sig) continue;
  // A success of a free-form tool resolves every error class of that tool.
  const last = scan.facts.findLast(fact => fact.sig === sig ||
   (fact.ok && fact.sig?.startsWith("free" + NUL) && sig.startsWith(fact.sig + NUL)));
  if (!last) continue;
  const passed = last.kind === "closed" || last.ok === true;
  if (entry.status === "open" && passed && !pinned.has(entry.id)) {
   entry.status = "closed";
   entry.closedGen = block.gen;
   autoClosed++;
   (block.notes ??= []).push("closed by a later success (unverified): " + entry.id);
  } else if (!entry.by && entry.status === "closed" && entry.closedGen === block.gen - 1 && !passed) {
   entry.status = "open";
   entry.closedGen = undefined;
   reopened++;
   (block.notes ??= []).push("reopened " + entry.id);
  } else continue;
  entry.gen = block.gen;
  const evidence = entryIds[last.m];
  if (evidence && !entry.ev.includes(evidence)) entry.ev.push(evidence);
 }
 return { autoClosed, reopened };
}

/** Only bypass a pair of maps on the same route. The one-pass limit covers the transcript;
 * the model and the run budget must also fit the block, steering, facts and prompt. */
function tryDirectPair(
 scan: ScanResult,
 fields: Omit<ReducerInput, "notes">,
 { options, messages, readerEstimator, services, inputBudget }: WindowPlanInput,
) {
 const { summaryModel, mapModel, singlePassMaxTokens } = options;
 if (scan.batches.length !== 2 || singlePassMaxTokens <= 0 || fields.facts.length > REDUCER_FACT_CAP ||
     summaryModel.provider !== mapModel.provider || summaryModel.id !== mapModel.id) return;
 const estimate = (text: string) => estimateTokens(text, summaryModel.provider, summaryModel.id, services.tokenCalibration);
 const transcript = scan.batches.map(mapBatchInput).join(NL);
 if (estimate(transcript) > singlePassMaxTokens) return;
 const notes = [transcript];
 const input = renderReducerInput({ ...fields, notes, direct: true });
 const request = services.scrubber.scrubValue(promptContext(REDUCER_PROMPT, input)).value;
 const tokens = estimate(JSON.stringify(request));
 if (tokens > inputBudget || modelRequestCapacityReason(summaryModel, tokens, outputCeiling(summaryModel, fields.budgetTokens))) return;

 const tokenEstimate = readerEstimator.text(transcript);
 scan.batches = [{ ...scan.batches[0], mapText: transcript, messages, endIndex: messages.length, tokenEstimate }];
 scan.mapInputTokens = tokenEstimate;
 return { notes, input };
}
