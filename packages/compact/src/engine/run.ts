/**
 * The block engine step: after extract (prune, scrub, backup), it finds the
 * base block, imports a legacy state, scans, maps, applies the code ops and
 * the reducer's ops, renders within the budget, scrubs and passes the yield
 * gate before staging.
 */

import type { Api, Context, Model } from "@earendil-works/pi-ai";
import type { ContinuityBlock, HandoffCoverage, LlmMessage, LoopOverride, SmartCompactDetails } from "../../../shared/src/types.ts";
import type { ReducerOutput } from "./types.ts";
import type { ExtractedRc, ReducedRc } from "../app/run-context.ts";
import { advance } from "../app/run-context.ts";
import { ModelCapacityError } from "../domain/error-classes.ts";
import { modelRequestCapacityReason } from "../domain/model-capacity.ts";
import { verifyCompactionYield } from "../domain/yield-gate.ts";
import { BudgetExceededError } from "../infra/services.ts";
import { BLOCK_ENGINE_ID, VERSION } from "../../../shared/src/constants.ts";
import { outputCeiling } from "../../../shared/src/utils/tokens.ts";
import { extractText, toolCallForResult } from "../utils/extraction.ts";
import { receiptTask, lastWorktreeState, matchesTask, suiteOnly } from "./task-evidence.ts";
import { paddedOverrideState } from "../utils/state.ts";
import { normalizeFactKey } from "../../../shared/src/utils/text.ts";
import { isRecord } from "../../../shared/src/utils/type-guards.ts";
import { transient } from "../domain/continuity.ts";
import { normalizeToolName, shellCommandArgument } from "../domain/tool-semantics.ts";
import { confirmsTask } from "./change-resolution.ts";
import { appendRecent, applyOps, carriedIssue, clipText, fitBlock, boundGoal, evIndexesOf, goalBound, goalPreview, oneLine, quotableLiterals, currentProgress, MAP_NOTE_MAX_TOKENS, type EvidenceContext } from "./block.ts";
import { blockIssues, findBase, planWindow, type PlanOptions } from "./plan.ts";
import { groupForDisplay, renderHandoff, type RenderInput } from "./render.ts";
import { literalKey, mapBatchInput, meshReplies, SUITE_CLAIM } from "./scan-window.ts";
import { emptyLiteralCounters, groupingCandidates, projectedReducerInput, promptContext, REDUCER_PROMPT, prepareReducerRequest, resolveLiterals, runLadder, runMaps, type EngineRung, type LadderResult, type MapOutcome, type LiteralCounters, type MapNote, type Complete } from "./reduce.ts";

const NL = String.fromCharCode(10);
const textOf = (message: LlmMessage) => extractText(message.content);

export interface EngineOptions extends PlanOptions {
 pinnedPaths?: readonly string[];
 anchors: Array<{ id: string; name: string }>;

 /** Whether the budget still allows a second reducer call (rung 2). */
 allowRung2: () => Promise<boolean>;
 /** The run's abort signal: every call carries it and no second rung starts once it is aborted (E7). */
 signal?: AbortSignal;
 /** The segmentation thinking level, given to map calls only. */
 mapThinkingLevel?: string;
 resolveMap?: () => Promise<boolean>;
 complete: Complete;
}

export interface EngineCounters {
 coverage: HandoffCoverage;
 ops: ReturnType<typeof applyOps>["counters"] | null;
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

function evidenceContext(
 { pinned, scan, latestUserTurn, sameRedactedScope, scrub, supportsReceipt }: ReturnType<typeof planWindow>,
 messages: LlmMessage[], entryIds: readonly (string | null)[], { literals, targets }: Pick<EvidenceContext, "literals" | "targets">,
): EvidenceContext {
 const users = new Map<number, string>();
 const seen = new Set<string>();
 const ambiguousUserText = new Set<string>();
 for (const { origin, m, text } of scan.quotes) {
  if (origin !== "user") continue;
  users.set(m, text);
  if (latestUserTurn.get(entryIds[m] ?? "") !== m) continue;
  if (seen.has(text)) ambiguousUserText.add(text);
  seen.add(text);
 }
 const { resultSignatures, promptFacts } = scan;
 const factMessages = new Map<string, number>();
 for (const fact of promptFacts) factMessages.set(fact.id, fact.m);
 // A reducer may cite the old pass alone. Check the whole window, including runs outside the prompt.
 const openFailures = new Map<string, number>();
 for (const [index, sig] of resultSignatures) {
  if (sig.startsWith("orphan\0")) continue;
  if (scan.failedResults.has(index)) openFailures.set(sig, index);
  else openFailures.delete(sig);
 }
 // A closed fact still names a real retry, but a later failure can make its task pending again.
 const resolvedFailures = new Map<string, number>();
 for (const fact of promptFacts) {
  if (fact.kind !== "closed") continue;
  const sig = resultSignatures.get(fact.m);
  if (sig && (openFailures.get(sig) ?? -1) > fact.m) continue;
  resolvedFailures.set(fact.id, fact.m);
  if (fact.from !== undefined) resolvedFailures.set("m" + fact.from, fact.m);
 }
 return {
  entryIds, targets, pinned, resultSignatures, openFailures, factMessages, resolvedFailures,
  latestUserTurn, sameRedactedScope, ambiguousUserText,
  supportsCompletion: (index, claim, proof, signature) => {
   const user = users.get(index);
   const whole = SUITE_CLAIM.test(claim);
   if (whole && !suiteOnly.test(claim)) return false;
   const receipt = receiptTask(claim);
   if (user !== undefined) return !receipt && (!whole || SUITE_CLAIM.test(user))
    && confirmsTask(user, entryIds[index], claim, proof, literals);
   const message = messages[index];
   const sig = resultSignatures.get(index);
   if (message?.role !== "toolResult" || (signature && sig !== signature)) return false;
   // The script body may be redacted while the child's action, path and count remain unambiguous.
   if (receipt) return supportsReceipt(index, receipt);
   if (!sig || sig.startsWith("orphan\0")) return false;
   const suite = scan.suiteRuns.has(index);
   if (whole && !suite) return false;
   if (signature) return true;
   const call = toolCallForResult(scan.tcIdx, message.toolCallId ?? "", index);
   return !!call && matchesTask(claim, call, suite);
  },
  isUser: (index, text) => text === undefined ? users.has(index) : users.get(index) === text,
  peerSender: (index, expected) => scan.steering.find(candidate => candidate.m === index && candidate.origin === "peer" && (!expected || candidate.from === expected))?.from ?? null,
  isErrorResult: index => scan.failedResults.has(index),
  failedResults: scan.failedResults,
  facts: scan.promptFacts,
  literals,
  scrub,
 };
}

/** Run the engine on an extracted context and return the reduced context. */
export async function runBlockEngine(rc: ExtractedRc, options: EngineOptions): Promise<{ rc: ReducedRc; counters: EngineCounters }> {
 const branch = rc.branch as readonly unknown[];
 const found = findBase(branch);
 rc.engineRun = { baseEntryId: found.baseEntryId };
 const entryIds = rc.currentKeptEntryIds as readonly (string | null)[];
 // Without summary credentials nothing is called: the carried block and the unreduced notes are the handoff.
 const noSummary = options.summaryCredentialsUnavailable === true;
 const plan = planWindow({
  found, branch, messages: rc.llmMessages, entryIds, toolEvidence: rc.toolEvidence, loopOverrides: rc.loopOverrides, prose: rc.prevContext,
  readerEstimator: rc.readerEstimator, services: rc.services, options, inputBudget: rc.services.budget.remainingInputTokens(),
 });
 const { block: imported, branchIds, danglingEv, scan, pinned, priorities, observed, fields, direct, scrub } = plan;
 rc.toolEvidence = undefined;
 const prose = fields.prose;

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
 const missingNote = (index: number, reason?: string) => {
  const batch = scan.batches[index];
  mapFallbacks++;
  return "batch " + (index + 1) + " (m" + batch.startIndex + "-m" + (batch.endIndex - 1) + ") not summarized: " + reason;
 };
 let mapsSkipped = 0;
 const mapped = scan.batches.length > 1;
 // The secondary route is needed only for maps or a retry, and a failed lookup is final for this run.
 let mapReady: boolean | undefined;
 const canMap = async () => mapReady ??= (await options.resolveMap?.()) ?? true;
 const { budget, scrubber, tokenCalibration } = rc.services;
 const price = (model: Model<Api>, body: Context) =>
  tokenCalibration.requestTokens(JSON.stringify(scrubber.scrubValue(body).value), model.provider, model.id);
 const reducerPrice = (input: string) => price(options.summaryModel, promptContext(REDUCER_PROMPT, input));
 let reserved = Infinity;
 if (!mapped) {
  notes = direct?.notes ?? [scan.batches[0] ? mapBatchInput(scan.batches[0]) : ""];
 } else {
  const anchors = options.anchors.map((anchor) => anchor.id + " " + anchor.name);
  const model = options.mapModel;
  const maxTokens = outputCeiling(model, MAP_NOTE_MAX_TOKENS);
  let room = budget.remainingInputTokens();
  let outputRoom = budget.remainingOutputTokens() - outputCeiling(options.summaryModel, options.budgetTokens);
  const available = !noSummary && await canMap();
  if (available && Number.isFinite(room)) {
   reserved = reducerPrice(projectedReducerInput(fields, scan.batches.length));
   room -= reserved;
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
   : !available ? scan.batches.map(() => ({ note: null, error: "map credentials unavailable" }))
   : await runMaps(scan, { model, maxTokens, refusal }, complete, anchors, options.signal);
  options.signal?.throwIfAborted();
  mapsSkipped = outcomes.filter((outcome) => outcome.skipped).length;
  // A failed map leaves one marker naming its range; the facts of that range still reach the reducer.
  notes = outcomes.map((outcome, index) => {
   if (outcome.note) { mapNotes.push(outcome.note); return JSON.stringify(outcome.note); }
   return missingNote(index, outcome.error);
  });
 }
 // Keep the scan's table and numbering intact if optional map references exceed the reservation.
 let table = scan.literals;
 if (mapNotes.length) {
  const sourceOf = (index: number) => scan.steering.find((candidate) => candidate.m === index)?.origin ?? null;
  const known = new Set(Array.from(scan.literals.values(), literalKey));
  for (const literal of resolveLiterals(mapNotes, rc.llmMessages, entryIds, sourceOf, scrub, literalCounters).values()) {
   const key = literalKey(literal);
   if (known.has(key)) continue;
   known.add(key);
   if (table === scan.literals) table = new Map(table);
   table.set("L" + table.size, literal);
  }
 }
 let request = direct ?? prepareReducerRequest({ ...fields, literals: table, notes, direct: !mapped });
 while (Number.isFinite(reserved) && reducerPrice(request.input) > reserved) {
  if (table !== scan.literals) table = scan.literals;
  else {
   // A map can exceed its estimate. Omit the largest whole note, never a condition inside it.
   const index = notes.reduce((best, note, i) =>
    !note.startsWith("batch ") && (best < 0 || note.length > notes[best].length) ? i : best, -1);
   if (index < 0) break;
   notes[index] = missingNote(index, "exceeds reducer reservation");
  }
  request = prepareReducerRequest({ ...fields, notes });
 }
 const { input, literals } = request;
 const ctx = evidenceContext(plan, rc.llmMessages, entryIds, request);
 // Rung 2 retries on the map model: without its credentials that call cannot succeed.
 const ladder: LadderResult = noSummary
  ? { output: null, rung: 3, notesOnly: true, parseFailures: 0 }
  : await runLadder(input, options.summaryModel, options.mapModel, outputCeiling(options.summaryModel, options.budgetTokens), complete,
   async () => !options.signal?.aborted && await options.allowRung2() && canMap(),
   { ...fields, literals, withheld: request.withheld });
 options.signal?.throwIfAborted();
 const duplicates = ladder.output?.duplicates ?? [];
 const candidates = duplicates.length ? groupingCandidates(imported, options.budgetTokens) : undefined;
 const peerSources = new Map<string, number>();
 const applied = ladder.output && applyOps(imported, ladder.output, ctx, peerSources);
 const output = applied?.output;
 for (const state of applied?.observations ?? []) {
  const value = state === "worktree" && lastWorktreeState(scan, rc.llmMessages);
  (imported.notes ??= []).push(value ? "Last observed worktree: " + value + "; recheck" : "Recheck " + state + " (unconfirmed)");
 }
 const ops = applied?.counters ?? null;
 // The goal is bounded once, to its share of the handoff budget; one that scrubs to nothing clears it instead of resurrecting the carried one.
 const goal = output?.goal;
 if (goal) {
  const literal = "lit" in goal ? literals.get(goal.lit) : undefined;
  const text = "text" in goal ? scrub(goal.text) : literal?.origin === "user" ? literal.text : undefined;
  if (text !== undefined && !transient(text)) imported.goal = boundGoal(text, options.budgetTokens);
 }
 if (imported.goal && !goalPreview(imported, goalBound(options.budgetTokens), literals.values())) imported.goal = null;
 imported.cover = { from: entryIds[0] ?? "", to: entryIds[entryIds.length - 1] ?? "" };
 // A peer request the agent has answered closes in code: its own successful reply is the evidence. A pinned one stays open.
 const replied = new Map(meshReplies(rc.llmMessages).filter((reply) => reply.ok).map((reply) => [reply.replyTo, reply.m]));
 let peerAnswered = 0;
 for (const entry of imported.entries) {
  if (entry.kind !== "constraint" || entry.status !== "open" || entry.origin !== "peer" || !entry.messageId || pinned.has(entry.id)) continue;
  const at = replied.get(entry.messageId);
  if (at === undefined || at <= (peerSources.get(entry.id) ?? -1)) continue;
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
 narrative.done = narrative.done.filter(item => {
  const text = oneLine(item.t);
  const copies = (args: Record<string, unknown>) => {
   const command = shellCommandArgument(args);
   return [args.code, args.script, command && /[\r\n]/.test(command) && command].some(body =>
    typeof body === "string" && !!body.trim() && text.includes(oneLine(body)));
  };
  let cited = false;
  for (const index of evIndexesOf(item, ctx)) {
   const message = rc.llmMessages[index];
   if (message?.role !== "toolResult") continue;
   const call = toolCallForResult(scan.tcIdx, message.toolCallId ?? "", index);
   if (!call) continue;
   cited = true;
   if (copies(call.arguments)) return false;
  }
  if (!cited) for (const call of scan.tcIdx.values()) if (copies(call.arguments)) return false;
  return true;
 });
 // The history quotes the window's peer and user messages by code, whatever the reducer made of them.
 const nominated = output ? (output.quotes ?? []).map(ref => Number(ref.slice(1))) : null;
 const wrote = scan.fileOps.modified.slice().sort((a, b) => b.lastModifiedIndex - a.lastModifiedIndex);
 for (const entry of imported.entries) entry.text = scrub(entry.text);
 const { earlier, recentDone, ...progress } = currentProgress(imported, narrative, ctx, rc.llmMessages);
 appendRecent(imported, { ...narrative, done: recentDone }, scan.quotes, nominated, wrote.map(file => file.path), (path, rank) => {
  const i = wrote[rank].lastModifiedIndex;
  const result = rc.llmMessages[i];
  const call = toolCallForResult(scan.tcIdx, result.toolCallId ?? "", i);
  const name = normalizeToolName(call?.name);
  if (!result.nestedCalls && name !== "edit" && normalizeToolName(result.toolName) !== "write") {
   // Legacy shell writes are file activity only, never task evidence.
   return name === "write" && !result.toolName ? undefined : "Wrote";
  }
  if (plan.supportsReceipt(i, { name: "edit", path })) return "Edited";
  if (plan.supportsReceipt(i, { name: "write", path })) return "Wrote";
 });
 const decisionsDropped = fitBlock(imported, pinned);
 const neverClosedIssues = imported.entries.filter(entry => carriedIssue(entry, imported.gen)).length;
 const freeFormIssuesCarried2 = imported.entries.filter(entry => carriedIssue(entry, imported.gen, 2) && entry.sig?.startsWith("free")).length;
 for (const item of imported.recent ?? []) item.text = scrub(item.text);

 // Rung 3 (4.4): batch notes newest first, the newest 6 user messages, then the previous summary prose.
 // A single batch has no note: the reducer read the rendered batch directly, and it is not carried here.
 let unreduced: RenderInput["unreduced"] = null;
 if (notesOnly) {
  const noteLines = (mapped ? notes : []).map((note, index) => (note.startsWith("batch ") ? note : "batch " + (index + 1) + ": " + note)).reverse();
  const users = scan.quotes.filter(quote => quote.origin === "user");
  const userLines = users.slice(-6).reverse().map(quote => "user message, not a constraint: " + clipText(quote.text, 240));
  // A restored transcript can supply old rules but is not a new request from the user.
  const quotes = new Map(users.map(quote => [entryIds[quote.m], quote.text]));
  let latestUser: string | undefined;
  for (let i = branch.length - 1; i >= 0 && latestUser === undefined && quotes.size; i--) {
   const source = branch[i];
   if (isRecord(source) && source.type === "message" && typeof source.id === "string"
     && isRecord(source.message) && source.message.role === "user") latestUser = quotes.get(source.id);
  }
  unreduced = { lines: [...noteLines, ...userLines].flatMap(line => line.split(NL)), prose, latestUser };
 }
 const banner = notesOnly ? "⚠ Handoff not updated by the model; previous state carried, notes below." + NL + NL : "";
 if (earlier.size) (imported.notes ??= []).push("Earlier assistant proposals, status unknown: " + earlier.size + " in details.block.notes");
 const display = candidates ? groupForDisplay(imported, duplicates, candidates, pinned) : undefined;
 const rendered = renderHandoff(display?.view ?? imported, {
  equivalents: display?.equivalents,
  budgetTokens: options.budgetTokens, pinned, pinnedPaths: options.pinnedPaths, knownPaths: scan.paths, knownCommands: scan.commands,
  backup: rc.backupPath, anchors: options.anchors.filter((anchor) => branchIds.has(anchor.id)),
  files: { modified: scan.fileOps.modified.map((file) => file.path), read: scan.fileOps.read, deleted: scan.fileOps.deleted },
  ...progress, unreduced, interruptedResearch: rc.interruptedResearch,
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
  method: "eesv", generationFallbacks, summarySource: notesOnly ? "fallback" : "llm",
  chunkCount: scan.batches.length,
  // Topics are the goal and the open entries (5.2): they feed the damage signal, not the batch layout.
  topics: [imported.goal ?? "", ...imported.entries.filter((entry) => entry.status === "open" && !entry.sourceMismatch).map((entry) => entry.text.slice(0, 60))].filter(Boolean).slice(0, 10),
  readFiles: scan.fileOps.read, modifiedFiles: scan.fileOps.modified.map((file) => file.path),
  totalMessages: rc.toCompact.length, totalTokensSummarized: scan.mapInputTokens,
  llmCalls: calls.batch + calls.assemble,
  profile: rc.profile, mode: rc.mode, backupPath: rc.backupPath, tokensSaved: yieldEstimate.estimatedSavedTokens,
  model: rc.modelLabel,
  version: VERSION, tokensBefore: rc.totalTokens, ...yieldEstimate,
  openLoops, redactions: rc.services.scrubber.count(),
  engine: BLOCK_ENGINE_ID, block: imported, blockBaseEntryId: found.baseEntryId ?? undefined,
  engineRung: ladder.rung, basesSkipped: found.basesSkipped, mapsSkipped,
   identifiersSeen: identifiers.length, identifiersKept: identifiers.filter((text) => summary.includes(text)).length,
 };
 // Last gate before the session file (E4): the block and its details are scrubbed as one value.
 const safe = rc.services.scrubber.scrubValue({ block: imported, details }).value as { block: ContinuityBlock; details: SmartCompactDetails };
 // A generated correlation id can resemble a phone number but must match the staged run.
 safe.details.runId = rc.runId;
 // Entry ids and hashes, added after scrubbing for the same reason.
 safe.details.keptTrim = rc.keptTrim;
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
 const coverage = { ...rendered.coverage, decisionsDropped };
 const counters = { coverage, ops, literals: literalCounters, autoClosed: observed.autoClosed, reopened: observed.reopened, danglingEv, mapCalls: calls.batch, mapFallbacks, mapsSkipped, basesSkipped: found.basesSkipped, rung: ladder.rung, parseFailures: ladder.parseFailures,
   mapInputTokens: scan.mapInputTokens, customOmitted: scan.counters.customOmitted, neverClosedIssues, freeFormIssuesCarried2, proseUnverified: rendered.proseUnverified, peerAnswered, peerOpenOver2: imported.entries.filter((entry) => entry.origin === "peer" && entry.status === "open" && entry.born <= imported.gen - 2).length };
 rc.engineRun.counters = counters;
 return { rc: advance<ExtractedRc, ReducedRc>(rc, "reduced"), counters };
}
