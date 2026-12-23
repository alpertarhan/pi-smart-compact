/** Model selection and execution must price the same history, including overrides and surviving evidence. */
import type { Api, Model } from "@earendil-works/pi-ai";
import type { BlockEntry, CompactionState, ContinuityBlock, ContinuityScope, LoopOverride, OpenLoop, SessionMessageEntry } from "../../../shared/src/types.ts";
import type { SmartCompactServices } from "../infra/services.ts";
import { modelRequestCapacityReason } from "../domain/model-capacity.ts";
import { BLOCK_ENGINE_ID, VERSION } from "../../../shared/src/constants.ts";
import { SecretScrubber } from "../../../shared/src/domain/scrub.ts";
import { outputCeiling } from "../../../shared/src/utils/tokens.ts";
import { estimateTokensAtFactor } from "../../../shared/src/utils/token-calibration.ts";
import { extractText, flattenToolCallBlock } from "../utils/extraction.ts";
import { originalCommandSignature } from "../domain/tool-semantics.ts";
import { applyLoopOverrides, isCompactionStateRecord, loadScopedLoopOverrides } from "../utils/state.ts";
import { normalizeFactKey } from "../../../shared/src/utils/text.ts";
import { isRecord } from "../../../shared/src/utils/type-guards.ts";
import { directiveKey } from "../domain/summary-parse.ts";
import { changeMatch, explicitChange, phraseIndex } from "./change-resolution.ts";
import { adoptBlock, decisionNotice, decisionOrigin, emptyBlock, goalPreview, importLegacyState, isBlockRecord, oneLine, quoteForms } from "./block.ts";
import { receiptEvidence, receiptTask, suiteOnly } from "./task-evidence.ts";
import { isLiveUserTurn, mapBatchInput, scanBatches, scanWindow, SUITE_CLAIM, type ScanInput, type ScanResult } from "./scan-window.ts";
import { promptContext, REDUCER_FACT_CAP, REDUCER_PROMPT, prepareReducerRequest, type ReducerInput } from "./reduce.ts";

const NL = String.fromCharCode(10);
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

/** Validate carried evidence against the branch Pi still exposes, without rewriting history. */
function carriedEntries(
 branch: readonly unknown[], base: ContinuityBlock, scrubber?: SmartCompactServices["scrubber"],
 window?: { entryIds: ScanInput["entryIds"]; quotes: ScanResult["quotes"] },
) {
 const branchIds = new Set<string | null>();
 const turns = new Map<string, string | undefined>();
 for (const entry of base.entries) {
  if (entry.origin !== "user") continue;
  if (entry.kind === "decision" && entry.wholeTurnId) turns.set(entry.wholeTurnId, undefined);
  else if (entry.kind === "constraint" || entry.kind === "decision") for (const id of entry.ev) turns.set(id, undefined);
 }
 if (window) for (const { origin, m } of window.quotes) {
  const id = window.entryIds[m];
  if (origin === "user" && id) turns.set(id, undefined);
 }
 // Pi retains the source id across edits. Only the last replacement is visible.
 const edits = new Map<string, unknown[]>();
 let goal = base.goal;
 const invalidQuotes = new Set<string>();
 const scrub = (text: string) => scrubber?.scrubText(text).value ?? text;
 if (window || turns.size || goal) {
  for (let i = branch.length - 1; i >= 0; i--) {
   const source = branch[i];
   if (!isRecord(source) || typeof source.id !== "string") continue;
   if (window) branchIds.add(source.id);
   if (source.type === "context_edit" && typeof source.targetId === "string") {
    const versions = edits.get(source.targetId) ?? [];
    versions.push(isRecord(source.replacement) ? source.replacement.content : null);
    edits.set(source.targetId, versions);
   }
   if (source.type !== "message" || source.customType !== undefined) continue;
   const versions = edits.get(source.id);
   if (!versions && !turns.has(source.id)) continue;
   const { message } = source as Partial<SessionMessageEntry>;
   if (message?.role !== "user") continue;
   const text = extractText(versions ? versions[0] : message.content);
   let ambiguousEdit = false;
   if (versions) {
    const latest = scrub(text);
    // A goal or recent quote may have been saved between two edits, without an evidence ID.
    for (const content of [message.content, ...versions.slice(1)]) {
     const previous = extractText(content);
     if (!previous || previous === text) continue;
     const masked = scrub(previous);
     if (masked === latest) ambiguousEdit = true;
     const visible = oneLine(masked);
     if (goal && phraseIndex(directiveKey(visible), directiveKey(goal)) >= 0) goal = null;
     if (window && base.recent?.length) {
      for (const quote of quoteForms(visible)) invalidQuotes.add(quote);
     }
    }
   }
   if (!ambiguousEdit && turns.has(source.id) && isLiveUserTurn(message, text)) turns.set(source.id, text);
  }
 }
 // Never match two placeholders. Compare the original turns locally without exposing their contents.
 const sameRedactedScope = (entry: BlockEntry, sourceId: string) => {
  const priorId = entry.wholeTurnId ?? (entry.ev.length === 1 ? entry.ev[0] : undefined);
  const prior = priorId && turns.get(priorId);
  const source = turns.get(sourceId);
  if (!prior || !source || scrub(prior) !== entry.text) return false;
  const original = explicitChange(source);
  return !!original?.scope && changeMatch(prior, original) === 2;
 };
 const latestUserTurn = new Map<string, number>();
 if (window) {
  const last = new Map<string, number>();
  for (const { origin, m, text } of window.quotes) {
   const id = window.entryIds[m];
   if (origin === "user" && id) last.set(turns.get(id) ?? text, m);
  }
  for (const [id, text] of turns) {
   if (text !== undefined) latestUserTurn.set(id, last.get(text) ?? -1);
  }
 }
 const copies = base.entries.map(entry => {
  const copy = { ...entry };
  if (window && entry.kind === "issue" && entry.sig && /^execute\0[^\0]+\0[^\0]*['"\x60\\]/.test(entry.sig)) {
   const result = branch.findIndex(row => isRecord(row) && row.type === "message" && typeof row.id === "string"
    && entry.ev.includes(row.id) && !edits.has(row.id) && isRecord(row.message) && row.message.role === "toolResult");
   const id = (branch[result] as SessionMessageEntry | undefined)?.message.toolCallId;
   for (let i = result - 1; id && i >= 0; i--) {
    const row = branch[i] as SessionMessageEntry;
    if (row?.type !== "message" || row.message?.role !== "assistant" || !Array.isArray(row.message.content)) continue;
    const call = row.message.content.flatMap(flattenToolCallBlock).find(call => call.id === id);
    if (!call) continue;
    if (!edits.has(row.id) && scrubber) copy.sig = originalCommandSignature(entry.sig, call.name, scrubber.scrubValue(call.arguments).value) ?? entry.sig;
    break;
   }
  }
  if (entry.origin !== "user") return copy;
  if ((entry.kind === "constraint" || (entry.kind === "decision" && !entry.wholeTurnId)) && entry.ev.some(id => edits.has(id))) {
   // A matching prefix can have acquired a new exception. Only another whole turn can vouch for it.
   if (entry.ev.some(id => {
    const turn = turns.get(id);
    return turn !== undefined && scrub(turn) === entry.text;
   })) delete copy.sourceMismatch;
   else copy.sourceMismatch = true;
  }
  if (entry.kind !== "decision" || !entry.wholeTurnId) return copy;
  const turn = turns.get(entry.wholeTurnId);
  if (turn !== undefined) {
   const visible = scrub(turn);
   if (turn === entry.text) copy.text = visible;
   if (visible === copy.text) return copy;
   // A less restrictive reader must not unmask a previous writer's quote.
   if (entry.text.includes("[REDACTED:") && new SecretScrubber(true, true).scrubText(turn).value === entry.text) return copy;
  }
  if (turn !== undefined || edits.has(entry.wholeTurnId)) copy.sourceMismatch = true;
  delete copy.wholeTurnId;
  return copy;
 });
 return { goal, entries: copies, branchIds, latestUserTurn, sameRedactedScope, invalidQuotes };
}

export function planWindow(input: WindowPlanInput) {
 const { found, branch, messages, entryIds, toolEvidence, loopOverrides, prose, readerEstimator, services, options } = input;
 const base = found.base ?? emptyBlock();
 const scrub = (text: string) => services.scrubber.scrubText(text).value;
 const { summaryModel, mapModel, batchMaxTokens } = options;
 const prices = services.tokenCalibration;
 const mapFactor = Math.max(1, prices.get(mapModel.provider, mapModel.id, "request"));
 // A single batch goes to the reducer; the mapper's framing must not force a split.
 const directFactor = prices.transcriptFactor(summaryModel.provider, summaryModel.id);
 const mapLimit = Math.floor(batchMaxTokens / mapFactor);
 const target = Math.max(mapLimit, Math.floor(batchMaxTokens / directFactor));
 const scanInput: ScanInput = {
  messages, toolEvidence, entryIds, branch, navigationEnabled: options.navigationEnabled,
  batchMaxTokens: target, maxMaps: options.maxMaps, estimator: readerEstimator, scrubText: scrub,
 };
 const scan = scanWindow(scanInput);
 const { goal, entries, branchIds, latestUserTurn, sameRedactedScope, invalidQuotes } = carriedEntries(branch, base, services.scrubber, { entryIds, quotes: scan.quotes });
 // This generation: the base plus one; a legacy state lands on it before any model call.
 const block: ContinuityBlock = {
  ...base, goal, gen: base.gen + 1, notes: [],
  entries,
  recent: base.recent?.filter(item => item.origin !== "user" || !invalidQuotes.has(item.text)).map(item => ({ ...item })),
 };
 // Ids the branch still contains: evidence and anchors that left the path are dropped, never refused (4.5).
 let danglingEv = 0;
 for (const entry of block.entries) {
  const kept = entry.ev.filter((id) => branchIds.has(id));
  danglingEv += entry.ev.length - kept.length;
  entry.ev = kept;
  if (entry.wholeTurnId && !kept.includes(entry.wholeTurnId)) delete entry.wholeTurnId;
 }
 const imported = found.legacy ? importLegacyState(block, found.legacy, options.budgetTokens) : block;
 const { pinned, priorities } = applyIssueOverrides(imported, loopOverrides);
 const supportsReceipt = receiptEvidence(scan.tcIdx, messages);
 const observed = applyObserved(imported, scan, pinned, entryIds, supportsReceipt);
 const lastUser = scan.quotes.findLast(candidate => candidate.origin === "user");
 const fields = {
  block: imported, literals: scan.literals, facts: scan.promptFacts, prose: found.baseIsNewest ? "" : prose, quotes: scan.quotes,
  lastUserMessage: lastUser?.text ?? null,
  focus: options.focus, userNote: options.userNote, budgetTokens: options.budgetTokens, pinned,
 };
 const relaxed = target > mapLimit;
 const direct = options.summaryCredentialsUnavailable || (!relaxed && scan.batches.length === 1)
  ? undefined : tryDirect(scan, fields, input, directFactor);
 if (relaxed && !direct) Object.assign(scan, scanBatches({ ...scanInput, batchMaxTokens: mapLimit }));
 return { block: imported, branchIds, latestUserTurn, sameRedactedScope, danglingEv, scan, pinned, priorities, observed, fields, direct, scrub, supportsReceipt };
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
 scrubber?: SmartCompactServices["scrubber"],
): CompactionState | null {
 const { base, legacy } = findBase(branch);
 if (!base || legacy) return null;
 const { goal, entries } = carriedEntries(branch, base, scrubber);
 const open = entries.filter(entry => entry.status === "open").reverse();
 const loops = blockIssues(base);
 const overrides = scope && loops.length ? loadScopedLoopOverrides(scope, scope.branchAncestryIds) : null;
 return {
  goal: goalPreview({ ...base, goal, entries }, Infinity) || null,
  openLoops: overrides?.length ? applyLoopOverrides(loops, overrides) : loops,
  constraints: open.filter(entry => entry.kind === "constraint" && entry.origin === "user" && !entry.sourceMismatch)
   .map(entry => ({ id: entry.id, text: entry.text, category: "requirement", confidence: 1, origin: "human" })),
  decisions: open.filter(entry => entry.kind === "decision" && entry.origin !== "peer").map(entry => ({
   id: entry.id, summary: decisionNotice(entry) ?? entry.text, type: "implicit", origin: decisionOrigin(entry),
  })),
  modifiedFiles: [], readFiles: [], deletedFiles: [], unresolvedErrors: [], resolvedErrors: [],
  topics: [], nextActions: [], criticalContext: [], sessionType: "discussion", compactionVersion: VERSION,
 };
}

/**
 * Code ops before the reducer (spec 4.3): close an open issue whose error is
 * closed in this window or whose command passed; reopen a tombstone of the
 * previous generation whose problem this window shows again.
 */
export function applyObserved(
 block: ContinuityBlock, scan: ScanResult, pinned: ReadonlySet<string>, entryIds: readonly (string | null)[] = [],
 supportsReceipt?: ReturnType<typeof receiptEvidence>,
): { autoClosed: number; reopened: number } {
 let autoClosed = 0;
 let reopened = 0;
 for (const entry of block.entries) {
  const sig = entry.sig;
  if (entry.kind !== "issue" || !sig) continue;
  const last = scan.facts.findLast(fact => fact.sig === sig);
  if (!last) continue;
  const passed = last.kind === "closed" || last.ok === true;
  if (entry.status === "open" && passed && !pinned.has(entry.id)) {
   if (SUITE_CLAIM.test(entry.text) && (!suiteOnly.test(entry.text) || !scan.suiteRuns.has(last.m))) continue;
   const receipt = receiptTask(entry.text);
   if (receipt && !supportsReceipt?.(last.m, receipt)) continue;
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

/** Before skipping maps, price the complete request including the block, steering, facts and prompt. */
function tryDirect(
 scan: ScanResult,
 fields: Omit<ReducerInput, "notes">,
 { options, messages, readerEstimator, services, inputBudget }: WindowPlanInput,
 factor: number,
) {
 const { summaryModel, mapModel, singlePassMaxTokens } = options;
 const pair = scan.batches.length === 2;
 if (scan.batches.length !== 1 && !pair) return;
 if (pair && (singlePassMaxTokens <= 0 || fields.facts.length > REDUCER_FACT_CAP ||
     summaryModel.provider !== mapModel.provider || summaryModel.id !== mapModel.id)) return;
 const { provider, id } = summaryModel;
 const transcript = scan.batches.map(mapBatchInput).join(NL);
 if (pair && estimateTokensAtFactor(transcript, provider, factor) > singlePassMaxTokens) return;
 const notes = [transcript];
 const prepared = prepareReducerRequest({ ...fields, notes, direct: true });
 const request = services.scrubber.scrubValue(promptContext(REDUCER_PROMPT, prepared.input)).value;
 const tokens = services.tokenCalibration.requestTokens(JSON.stringify(request), provider, id);
 if (tokens > inputBudget || modelRequestCapacityReason(summaryModel, tokens, outputCeiling(summaryModel, fields.budgetTokens))) return;

 if (pair) {
  const tokenEstimate = readerEstimator.text(transcript);
  scan.batches = [{ ...scan.batches[0], mapText: transcript, messages, endIndex: messages.length, tokenEstimate }];
  scan.mapInputTokens = tokenEstimate;
 }
 return { notes, ...prepared };
}
