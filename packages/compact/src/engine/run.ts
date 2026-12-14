/**
 * The block engine step: after extract (prune, scrub, backup), it finds the
 * base block, imports a legacy state, scans, maps, applies the code ops and
 * the reducer's ops, renders within the budget, scrubs and passes the yield
 * gate before staging.
 */

import type { Api, Context, Model } from "@earendil-works/pi-ai";
import type { CompactionState, ContinuityBlock, ContinuityScope, LlmMessage, LoopOverride, OpenLoop, ReducerOutput, SmartCompactDetails } from "../../../shared/src/types.ts";
import type { ExtractedRc, ReducedRc } from "../app/run-context.ts";
import { advance } from "../app/run-context.ts";
import { ModelCapacityError } from "../domain/error-classes.ts";
import { modelRequestCapacityReason } from "../domain/model-capacity.ts";
import { verifyCompactionYield } from "../domain/yield-gate.ts";
import { BudgetExceededError } from "../infra/services.ts";
import { BLOCK_ENGINE_ID, VERSION } from "../../../shared/src/constants.ts";
import { estimateTokens, outputCeiling } from "../../../shared/src/utils/tokens.ts";
import { extractText } from "../utils/extraction.ts";
import { applyLoopOverrides, isCompactionStateRecord, loadScopedLoopOverrides, paddedOverrideState } from "../utils/state.ts";
import { normalizeFactKey } from "../../../shared/src/utils/text.ts";
import { appendRecent, applyOps, clipText, emptyBlock, fitBlock, boundGoal, importLegacyState, quotableLiterals, isBlockRecord, readableRecent, resolveLiteral, currentProgress, MAP_NOTE_MAX_TOKENS, type EvidenceContext } from "./block.ts";
import { groupForDisplay, renderHandoff } from "./render.ts";
import { literalKey, mapBatchInput, meshReplies, scanWindow, type ScanResult } from "./scan-window.ts";
import { emptyLiteralCounters, groupingCandidates, projectedReducerInput, promptContext, REDUCER_FACT_CAP, REDUCER_PROMPT, renderReducerInput, type ReducerInput, resolveLiterals, runLadder, runMap, type EngineRung, type LadderResult, type MapOutcome, type LiteralCounters, type MapNote, type Complete } from "./reduce.ts";

const NL = String.fromCharCode(10);
const NUL = String.fromCharCode(0);
type BranchEntry = { type?: unknown; details?: { engine?: unknown; block?: unknown; compactionState?: unknown } };
type LegacyState = Parameters<typeof importLegacyState>[1];

export interface EngineOptions {
 summaryModel: Model<Api>;
 mapModel: Model<Api>;
 maxMaps: number;
 budgetTokens: number;
 batchMaxTokens: number;
 singlePassMaxTokens: number;
 navigationEnabled: boolean;
 pinnedPaths?: readonly string[];
 anchors: Array<{ id: string; name: string }>;
 focus: string | null;
 userNote: string | null;
 /** Whether the budget still allows a second reducer call (rung 2). */
 allowRung2: () => Promise<boolean>;
 /** The run's abort signal: every call carries it and no second rung starts once it is aborted (E7). */
 signal?: AbortSignal;
 /** The segmentation thinking level, given to map calls only. */
 mapThinkingLevel?: string;
 /** A stage whose credentials could not be resolved makes no call; the handoff says so. */
 summaryCredentialsUnavailable?: boolean;
 mapCredentialsUnavailable?: boolean;
 complete: Complete;
}

export interface EngineCounters {
 ops: ReturnType<typeof applyOps> | null;
 literals: LiteralCounters;
 autoClosed: number;
 reopened: number;
 /** evidence ids of the base that the branch no longer contains, dropped (4.5) */
 danglingEv: number;
 /** maps dispatched, and maps that left a marker instead of a note (9.1) */
 mapCalls: number;
 mapFallbacks: number;
 /** block entries newer than the base that were passed over because their block could not be read */
 basesSkipped: number;
 /** batches not sent to a map: the request would not fit the model's context window */
 mapsSkipped: number;
 rung: EngineRung;
 parseFailures: number;
 /** Soak fields with no other home (9.1, 3.6): map input size, custom messages left out of it, issues open for generations, unverified tokens. */
 mapInputTokens: number;
 customOmitted: Record<string, number>;
 neverClosedIssues: number;
 freeFormIssuesCarried2: number;
 proseUnverified: number;
 /** Peer requests closed in code because the agent's own reply succeeded; peer requests still open two or more generations after they arrived. */
 peerAnswered: number;
 peerOpenOver2: number;
}

/** The base: the latest compaction entry on this branch whose details carry a readable block, the newest legacy entry after it for import, and how many block entries newer than the base were passed over. */
export function findBase(branch: readonly unknown[] | unknown[]): { base: ContinuityBlock | null; baseEntryId: string | null; legacy: LegacyState | null; baseIsNewest: boolean; basesSkipped: number } {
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
    base = readableRecent(details.block);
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

export function applyIssueOverrides(block: ContinuityBlock, overrides: readonly LoopOverride[]) {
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

function blockIssues(block: ContinuityBlock, priorities?: ReadonlyMap<string, OpenLoop["priority"]>): OpenLoop[] {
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
 const loops = blockIssues(base);
 const overrides = scope && loops.length ? loadScopedLoopOverrides(scope, scope.branchAncestryIds) : null;
 return {
  goal: base.goal, openLoops: overrides?.length ? applyLoopOverrides(loops, overrides) : loops,
  constraints: open.filter(entry => entry.kind === "constraint" && entry.origin === "user")
   .map(entry => ({ id: entry.id, text: entry.text, category: "requirement", confidence: 1, origin: "human" })),
  decisions: open.filter(entry => entry.kind === "decision" && entry.origin !== "peer")
   .map(entry => ({ id: entry.id, summary: entry.text, type: "implicit" })),
  modifiedFiles: [], readFiles: [], deletedFiles: [], unresolvedErrors: [], resolvedErrors: [],
  topics: [], nextActions: [], criticalContext: [], sessionType: "discussion", compactionVersion: VERSION,
 };
}

function evidenceContext(pinned: ReadonlySet<string>, scan: ScanResult, messages: LlmMessage[], entryIds: readonly (string | null)[], scrub: (text: string) => string): EvidenceContext {
 return {
  entryIds, pinned,
  isUser: (index) => scan.steering.some((candidate) => candidate.m === index && candidate.origin === "user"),
  peerSender: (index, expected) => scan.steering.find(candidate => candidate.m === index && candidate.origin === "peer" && (!expected || candidate.from === expected))?.from ?? null,
  isErrorResult: (index) => messages[index]?.role === "toolResult" && Boolean(messages[index].isError),
  facts: scan.promptFacts,
  literals: scan.literals,
  scrub,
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

const textOf = (message: LlmMessage) => extractText(message.content);
/** Only bypass a pair of maps on the same route. The one-pass limit covers the transcript;
 * the model and the run budget must also fit the block, steering, facts and prompt. */
export function tryDirectPair(
 scan: ScanResult,
 fields: Omit<ReducerInput, "notes">,
 { summaryModel, mapModel, singlePassMaxTokens }: Pick<EngineOptions, "summaryModel" | "mapModel" | "singlePassMaxTokens">,
 { llmMessages, readerEstimator, services }: Pick<ExtractedRc, "llmMessages" | "readerEstimator" | "services">,
 inputBudget = services.budget.remainingInputTokens(),
) {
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
 scan.batches = [{ ...scan.batches[0], mapText: transcript, messages: llmMessages, endIndex: llmMessages.length, tokenEstimate }];
 scan.mapInputTokens = tokenEstimate;
 return { notes, input };
}

/** Run the engine on an extracted context and return the reduced context. */
export async function runBlockEngine(rc: ExtractedRc, options: EngineOptions): Promise<{ rc: ReducedRc; counters: EngineCounters }> {
 const branch = rc.branch as readonly unknown[];
 const found = findBase(branch);
 rc.engineRun = { baseEntryId: found.baseEntryId };
 const base = found.base ?? emptyBlock();
 // This generation: the base plus one; a legacy state lands on it before any model call.
 const block: ContinuityBlock = {
  ...base, gen: base.gen + 1, notes: [],
  entries: base.entries.map((entry) => ({ ...entry })),
  recent: base.recent?.map((item) => ({ ...item })),
 };
 // Ids the branch still contains: evidence and anchors that left the path are dropped, never refused (4.5).
 // An entry without an id is on no one's branch: it must not make an id-less anchor or evidence id count as present.
 const branchIds = new Set((branch as Array<{ id?: string }>).map((entry) => (typeof entry?.id === "string" ? entry.id : null)));
 let danglingEv = 0;
 for (const entry of block.entries) {
  const kept = entry.ev.filter((id) => branchIds.has(id));
  danglingEv += entry.ev.length - kept.length;
  entry.ev = kept;
 }
 const imported = found.legacy ? importLegacyState(block, found.legacy, options.budgetTokens) : block;
 const scrub = (text: string) => rc.services.scrubber.scrubText(text).value;
 const entryIds = rc.currentKeptEntryIds as readonly (string | null)[];
 const scan = scanWindow({
  messages: rc.llmMessages, toolEvidence: rc.toolEvidence, entryIds, branch, navigationEnabled: options.navigationEnabled,
  batchMaxTokens: options.batchMaxTokens, maxMaps: options.maxMaps,
  estimator: rc.readerEstimator, scrubText: scrub,
 });
 rc.toolEvidence = undefined;
 const { pinned, priorities } = applyIssueOverrides(imported, rc.loopOverrides);
 const observed = applyObserved(imported, scan, pinned, entryIds);
 const lastUserIndex = scan.steering.findLast((candidate) => candidate.origin === "user")?.m;
 const prose = found.baseIsNewest ? "" : rc.prevContext;
 const fields = {
  block: imported, literals: scan.literals, facts: scan.promptFacts, prose, quotes: scan.quotes,
  lastUserMessage: lastUserIndex === undefined ? null : textOf(rc.llmMessages[lastUserIndex]),
  focus: options.focus, userNote: options.userNote, budgetTokens: options.budgetTokens, pinned,
 };

 // Without summary credentials nothing is called: the carried block and the unreduced notes are the handoff.
 const noSummary = options.summaryCredentialsUnavailable === true;
 // Maps: one batch is read by the reducer directly; otherwise one call per batch in parallel.
 const literalCounters = emptyLiteralCounters();
 const mapNotes: MapNote[] = [];
 let notes: string[];
 const calls = { batch: 0, assemble: 0 };
 const complete: Complete = async (model, body, opts) => {
  options.signal?.throwIfAborted();
  const phase = opts.phase ?? "assemble";
  calls[phase]++;
  try {
   return await options.complete(model, body, {
    ...opts,
    ...(options.signal ? { signal: options.signal } : {}),
    ...(phase === "batch" && options.mapThinkingLevel ? { reasoning: options.mapThinkingLevel } : {}),
   });
  } catch (error) {
   // The adapter refuses these before dispatch; provider failures still count.
   if (error instanceof ModelCapacityError || error instanceof BudgetExceededError) calls[phase]--;
   throw error;
  }
 };
 let mapFallbacks = 0;
 let mapsSkipped = 0;
 const direct = noSummary ? undefined : tryDirectPair(scan, fields, options, rc);
 const mapped = scan.batches.length > 1;
 if (!mapped) {
  notes = direct?.notes ?? [scan.batches[0] ? mapBatchInput(scan.batches[0]) : ""];
 } else {
  const anchors = options.anchors.map((anchor) => anchor.id + " " + anchor.name);
  const { budget, scrubber, tokenCalibration } = rc.services;
  const price = (model: Model<Api>, body: Context) =>
   estimateTokens(JSON.stringify(scrubber.scrubValue(body).value), model.provider, model.id, tokenCalibration);
  const model = options.mapModel;
  const maxTokens = outputCeiling(model, MAP_NOTE_MAX_TOKENS);
  let room = budget.remainingInputTokens();
  let outputRoom = budget.remainingOutputTokens() - outputCeiling(options.summaryModel, options.budgetTokens);
  if (!noSummary && !options.mapCredentialsUnavailable && Number.isFinite(room)) {
   room -= price(options.summaryModel, promptContext(REDUCER_PROMPT, projectedReducerInput(fields, scan.batches.length)));
  }
  // Charge each accepted map once, synchronously, before dispatching the next one in parallel.
  const refusal = (body: Context) => {
   const input = price(model, body);
   const reason = modelRequestCapacityReason(model, input, maxTokens);
   if (reason) return reason;
   if (input > room || maxTokens > outputRoom) return "token budget reserved for reducer";
   room -= input;
   outputRoom -= maxTokens;
  };
  // Without map credentials no map is tried: every batch keeps a marker naming the cause.
  const outcomes: MapOutcome[] = noSummary ? []
   : options.mapCredentialsUnavailable ? scan.batches.map(() => ({ note: null, error: "map credentials unavailable" }))
   : await Promise.all(scan.batches.map((batch) =>
    runMap(batch, { model, maxTokens, refusal }, scan.promptFacts, complete, anchors)));
  options.signal?.throwIfAborted();
  mapsSkipped = outcomes.filter((outcome) => outcome.skipped).length;
  // A failed map leaves one marker naming its range; the facts of that range still reach the reducer.
  notes = outcomes.map((outcome, index) => {
   if (outcome.note) { mapNotes.push(outcome.note); return JSON.stringify(outcome.note); }
   mapFallbacks++;
   const batch = scan.batches[index];
   return "batch " + (index + 1) + " (m" + batch.startIndex + "-m" + (batch.endIndex - 1) + ") not summarized: " + outcome.error;
  });
 }
 // The prompt and the applier share the scan's table and numbering.
 if (mapNotes.length) {
  const sourceOf = (index: number) => scan.steering.find((candidate) => candidate.m === index)?.origin ?? null;
  const known = new Set(Array.from(scan.literals.values(), literalKey));
  for (const literal of resolveLiterals(mapNotes, rc.llmMessages, entryIds, sourceOf, scrub, literalCounters).values()) {
   const key = literalKey(literal);
   if (known.has(key)) continue;
   known.add(key);
   scan.literals.set("L" + scan.literals.size, literal);
  }
 }
 const ctx = evidenceContext(pinned, scan, rc.llmMessages, entryIds, scrub);

 const input = direct?.input ?? renderReducerInput({ ...fields, notes, direct: !mapped });
 // Rung 2 retries on the map model: without its credentials that call cannot succeed.
 const ladder: LadderResult = noSummary
  ? { output: null, rung: 3, notesOnly: true, parseFailures: 0 }
  : await runLadder(input, options.summaryModel, options.mapModel, outputCeiling(options.summaryModel, options.budgetTokens), complete, async () => !options.signal?.aborted && !options.mapCredentialsUnavailable && options.allowRung2(), fields);
 options.signal?.throwIfAborted();
 const output: ReducerOutput | null = ladder.output;
 const duplicates = output?.duplicates ?? [];
 const candidates = duplicates.length ? groupingCandidates(imported, options.budgetTokens) : undefined;
 const ops = output ? applyOps(imported, output, ctx) : null;
 // The goal is bounded once, to its share of the handoff budget; one that scrubs to nothing clears it instead of resurrecting the carried one.
 const goal = output?.goal;
 if (goal && "lit" in goal) {
  const literal = resolveLiteral(scan.literals, goal.lit);
  if (literal?.origin === "user") imported.goal = boundGoal(literal.text, options.budgetTokens);
 } else if (goal) imported.goal = boundGoal(scrub(goal.text), options.budgetTokens);
 imported.cover = { from: entryIds[0] ?? "", to: entryIds[entryIds.length - 1] ?? "" };
 // A peer request the agent has answered closes in code: its own successful reply is the evidence. A pinned one stays open.
 const replied = new Map(meshReplies(rc.llmMessages).filter((reply) => reply.ok).map((reply) => [reply.replyTo, reply.m]));
 let peerAnswered = 0;
 for (const entry of imported.entries) {
  if (entry.kind !== "constraint" || entry.status !== "open" || entry.origin !== "peer" || !entry.messageId || pinned.has(entry.id)) continue;
  const at = replied.get(entry.messageId);
  if (at === undefined) continue;
  entry.status = "closed";
  entry.closedGen = imported.gen;
  entry.gen = imported.gen;
  const evidence = entryIds[at];
  if (evidence && !entry.ev.includes(evidence)) entry.ev.push(evidence);
  (imported.notes ??= []).push("answered by the agent (unverified): " + entry.id);
  peerAnswered++;
 }
 const notesOnly = ladder.notesOnly;
 const narrative: ReducerOutput = output ?? { ops: [], done: [], inFlight: [], next: [] };
 // The history quotes the window's peer and user messages by code, whatever the reducer made of them.
 const nominated = output ? (output.quotes ?? []).map(ref => Number(ref.slice(1))) : null;
 const wrote = scan.fileOps.modified.slice().sort((a, b) => b.lastModifiedIndex - a.lastModifiedIndex).map((file) => file.path);
 appendRecent(imported, narrative, scan.quotes, nominated, wrote);
 fitBlock(imported);
 // Issues that stay open generation after generation (3.6): all open ones past three generations, free-form ones past two.
 const carried = (generations: number, free: boolean) => imported.entries.filter((entry) => entry.kind === "issue" && entry.status === "open" && entry.born <= imported.gen - generations && (!free || Boolean(entry.sig?.startsWith("free")))).length;
 for (const entry of imported.entries) entry.text = scrub(entry.text);
 for (const item of imported.recent ?? []) item.text = scrub(item.text);

 // Rung 3 (4.4): batch notes newest first, the newest 6 user messages, then the previous summary prose.
 // A single batch has no note: the reducer read the rendered batch directly, and it is not carried here.
 const noteLines = (mapped ? notes : []).map((note, index) => (note.startsWith("batch ") ? note : "batch " + (index + 1) + ": " + note)).reverse();
 const userLines = scan.steering.filter((candidate) => candidate.origin === "user").slice(-6).reverse()
  .map((candidate) => "user message, not a constraint: " + clipText(scrub(textOf(rc.llmMessages[candidate.m])), 240));
 const unreduced = notesOnly ? { lines: [...noteLines, ...userLines].flatMap((line) => line.split(NL)), prose } : null;
 const banner = notesOnly ? "⚠ Handoff not updated by the model; previous state carried, notes below." + NL + NL : "";
 const { earlier, ...progress } = currentProgress(imported, narrative, ctx, rc.llmMessages);
 if (earlier.size) (imported.notes ??= []).push("Earlier assistant proposals, status unknown: " + earlier.size + " in details.block.notes");
 const view = candidates ? groupForDisplay(imported, duplicates, candidates, pinned) : imported;
 const rendered = renderHandoff(view, {
  budgetTokens: options.budgetTokens, pinned, pinnedPaths: options.pinnedPaths, knownPaths: scan.paths, knownCommands: scan.commands,
  backup: rc.backupPath, anchors: options.anchors.filter((anchor) => branchIds.has(anchor.id)),
  files: { modified: scan.fileOps.modified.map((file) => file.path), read: scan.fileOps.read, deleted: scan.fileOps.deleted },
  ...progress, unreduced,
 }, text => rc.readerEstimator.text(banner + text));
 // Keep unconfirmed proposals inspectable without putting them back into the next prompt.
 for (const text of earlier) (imported.notes ??= []).push("Earlier assistant proposal (status unknown): " + clipText(scrub(text), 300));
 const summary = scrub(banner + rendered.summary);
 const yieldEstimate = verifyCompactionYield(rc.totalTokens, rc.readerEstimator.text(summary), rc.compactionPlan);
 const generationFallbacks = noSummary ? ["summary credentials unavailable"] : [
  ...(mapFallbacks ? [mapFallbacks + " map fallbacks"] : []),
  // The label names the cause of the last attempt (4.4).
  ...(notesOnly ? [ladder.failure?.startsWith("reducer failed") ? "reducer failed" : ladder.failure ? "reducer output invalid" : "notes only"] : []),
 ];
 const openLoops = blockIssues(imported, priorities);
 // Identifiers named in user, peer and assistant text (tool results excluded), with the live filter the quote index
 // uses: a previous handoff or an injected message in the window is not conversation and is not counted.
 const identifiers = [...new Set([...scan.quotes.map((quote) => quote.text), ...rc.llmMessages.filter((message) => message.role === "assistant").map(textOf)].flatMap(quotableLiterals))];
 const details: SmartCompactDetails = {
  // 10.9.0 and rc.1 validate this session field against a fixed set of methods.
  runId: rc.runId, method: "eesv", generationFallbacks, summarySource: notesOnly ? "fallback" : "llm",
  chunkCount: scan.batches.length,
  // Topics are the goal and the open entries (5.2): they feed the damage signal, not the batch layout.
  topics: [imported.goal ?? "", ...imported.entries.filter((entry) => entry.status === "open").map((entry) => entry.text.slice(0, 60))].filter(Boolean).slice(0, 10),
  readFiles: scan.fileOps.read, modifiedFiles: scan.fileOps.modified.map((file) => file.path),
  totalMessages: rc.toCompact.length, totalTokensSummarized: scan.mapInputTokens,
  llmCalls: calls.batch + calls.assemble,
  profile: rc.profile, mode: rc.mode, backupPath: rc.backupPath, tokensSaved: yieldEstimate.estimatedSavedTokens,
  model: rc.modelLabel,
  version: VERSION, tokensBefore: rc.totalTokens, ...yieldEstimate,
  openLoops, redactions: rc.services.scrubber.count(),
  engine: BLOCK_ENGINE_ID, block: imported, engineRung: ladder.rung, basesSkipped: found.basesSkipped, mapsSkipped,
   identifiersSeen: identifiers.length, identifiersKept: identifiers.filter((text) => summary.includes(text)).length,
 };
 // Last gate before the session file (E4): the block and its details are scrubbed as one value.
 const safe = rc.services.scrubber.scrubValue({ block: imported, details }).value as { block: ContinuityBlock; details: SmartCompactDetails };
 safe.details.redactions = rc.services.scrubber.count();
 const overrides: LoopOverride[] = [];
 for (const { id, text, status } of safe.block.entries) {
  if (status !== "open" || (!pinned.has(id) && !priorities.has(id))) continue;
  overrides.push({ id, summaryKey: normalizeFactKey(text), ...(pinned.has(id) && { pinned: true }), priority: priorities.get(id) });
 }
 const compactionState = paddedOverrideState(rc.continuityScope, overrides);
 Object.assign(rc, {
  finalSummary: summary, generationFallbacks, llmCalls: details.llmCalls,
  chunkCount: scan.batches.length, compactionState, details: safe.details, tokensSaved: yieldEstimate.estimatedSavedTokens,
 });
 const counters = { ops, literals: literalCounters, autoClosed: observed.autoClosed, reopened: observed.reopened, danglingEv, mapCalls: calls.batch, mapFallbacks, mapsSkipped, basesSkipped: found.basesSkipped, rung: ladder.rung, parseFailures: ladder.parseFailures,
   mapInputTokens: scan.mapInputTokens, customOmitted: scan.counters.customOmitted, neverClosedIssues: carried(3, false), freeFormIssuesCarried2: carried(2, true), proseUnverified: rendered.proseUnverified, peerAnswered, peerOpenOver2: imported.entries.filter((entry) => entry.origin === "peer" && entry.status === "open" && entry.born <= imported.gen - 2).length };
 rc.engineRun.counters = counters;
 return { rc: advance<ExtractedRc, ReducedRc>(rc, "reduced"), counters };
}
