import type { ObservedFact, SaidCandidate } from "./scan-window.ts";
/**
 * The continuity block: code-owned state the reducer edits through ops.
 *
 * Every op is accepted or rejected on its own and nothing here throws: a bad
 * op skips that op and is noted and counted, never the whole output. The
 * strict rules are the closed set of spec 3.6 (anti-fabrication, scrub, the
 * token budget); everything else labels or degrades.
 */

import type { BlockEntry, BlockKind, BlockOrigin, BlockRecentItem, ContinuityBlock, LlmMessage } from "../../../shared/src/types.ts";
import type { BlockLiteral, BlockOp, ProgressItem, ReducerOutput, UserEvidence } from "./types.ts";
import { groundedNarrative, needsWholeTurn, phraseIndex, resolveUserChanges, withdrawsPeerRequest } from "./change-resolution.ts";
import { CONSTRAINT_STORE_CAP } from "../../../shared/src/constants.ts";
import { estimateTokens } from "../../../shared/src/utils/tokens.ts";
import { normalizeFactKey } from "../../../shared/src/utils/text.ts";
import { extractText, HISTORY_SUMMARY_RE, isNonLiveConstraintText } from "../utils/extraction.ts";
import { extractFileRefs } from "../utils/file-ref-detect.ts";
import { fileKey, fileTask } from "./task-evidence.ts";
import { decisionPriority, legacyGoal, observation, pastDecision, transient } from "../domain/continuity.ts";
import { directiveKey, labelledEvidence } from "../domain/summary-parse.ts";

const OPS_CAP = 40;
/** The goal is one line of the handoff: text past its bound is the previous summary's prose, not a direction. */
const GOAL_CHARS = 1_200;
/** Share of the summary budget the goal may take, in characters where the budget is known. */
const GOAL_SHARE = 0.16;
/** Share of the summary budget that the other single lines may take: the line naming what blocks progress and the backup line. */
export const ONE_LINE_SHARE = 0.08;
/** Share of the summary budget that each of the three short sections (done, in progress, fixed critical lines) may take. */
export const SECTION_SHARE = 0.02;
/** Output ceiling of one map call: each batch's notes stay short. */
export const MAP_NOTE_MAX_TOKENS = 350;

/** One stored text is one line wherever it is shown: a text line that looks like another entry would mislead the model. */
export const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** The goal's bound in characters: GOAL_CHARS, or its share of the budget in characters where that is smaller. One bound for storing, telling the reducer and rendering. */
export const goalBound = (budgetTokens = Number.POSITIVE_INFINITY) => Math.min(GOAL_CHARS, Math.floor(GOAL_SHARE * budgetTokens));

/** The goal as it is stored or shown: one line of at most goalBound characters. */
export const boundGoal = (text: string, budgetTokens = Number.POSITIVE_INFINITY) => oneLine(text).slice(0, goalBound(budgetTokens)) || null;
// A reducer can repeat or reword an old issue without observing it again.
export const carriedIssue = (entry: BlockEntry, gen: number, generations = 3) =>
 entry.kind === "issue" && entry.status === "open" && entry.born <= gen - generations;

export const needsRecheck = (entry: BlockEntry, gen: number) =>
 carriedIssue(entry, gen) || (entry.kind === "issue" && !!observation(entry.text));

const DECISIONS_KEPT = 30;
const ENTRY_TEXT_CAP = 300;
const REJECTED_CAP = 200;
/** The history is bounded in tokens, not in generations: the newest two keep their whole bucket and older ones compress. */
const RECENT_TOKENS = 1_500;
const RECENT_DONE_PER_GEN = 3;
const RECENT_SAID_PER_GEN = 4;
const SAID_CHARS = 400;
const FULL_GENS = 2;
const OLD_DONE_KEPT = 2;
const OLD_DONE_CHARS = 120;
const OLD_SAID_HEAD = 160;
/** An aged rules quote keeps the head the reducer sees: rules are words, and no literal tail can stand in for them. */
const OLD_RULES_HEAD = 240;
const OLD_SAID_LITERALS = 6;
/** What a history line costs beyond its text: its label, "- gen 15 sc-techlead said: ". */
const RECENT_LINE_TOKENS = 8;
/** Modified files the history names when no outcome does: the newest three. */
const WROTE_PER_GEN = 3;

/** What the model may cite: m<i> is an index into the window, L<n> a literal of the scan. */
export interface EvidenceContext {
 pinned?: ReadonlySet<string>;
 /** Parallel to the window messages: the branch entry id of each, or null when it is not on the branch. */
 entryIds: readonly (string | null)[];
 /** A live user turn, optionally matching its entire scrubbed text. */
 isUser: (index: number, wholeText?: string) => boolean;
 supportsCompletion: (index: number, claim: string, proof?: UserEvidence, signature?: string) => boolean;
 /** Source entry id to the last occurrence of the same original words in this window. */
 latestUserTurn: ReadonlyMap<string, number>;
 sameRedactedScope?: (entry: BlockEntry, sourceId: string) => boolean;
 ambiguousUserText: ReadonlySet<string>;
 /** Sender of the agent_mesh message at an index, or null when it is not one. */
 peerSender: (index: number, expected?: string) => null | string;
 /** Only normalized failures can reopen a closed issue. */
 isErrorResult: (index: number) => boolean;
 /** Scan verdicts include shell failures without isError and exclude clean no-match exits. */
 failedResults: ReadonlySet<number>;
 resultSignatures: ReadonlyMap<number, string>;
 openFailures: ReadonlyMap<string, number>;
 factMessages: ReadonlyMap<string, number>;
 resolvedFailures: ReadonlyMap<string, number>;
 /** Visible user targets before any ops ran. A withheld source (null) admits exact reaffirmation only. */
 targets: ReadonlyMap<string, string | null>;
 literals: ReadonlyMap<string, BlockLiteral>;
 /** the window's observed facts: an issue opened from one of them carries its signature, so code can close it */
 facts: readonly ObservedFact[];
 scrub: (text: string) => string;
}

/** Harm and structural counters of one generation; every strict rule has one (spec 3.6, 9.1). */
export interface OpCounters {
 opsApplied: number;
 opsRejected: number;
 opsInvalid: number;
 opsSkipped: number;
 validOpsDiscarded: number;
 closeOpsRejectedNoEvidence: number;
 textOnlyConstraintOpsRejected: number;
 supersedeOpsRejected: number;
 userDecisionOpsRejected: number;
 reopenOpsRejected: number;
 /** an update that would change an entry's origin (H5), and peer evidence over an entry it has no authority over (H5) */
 originChangeOpsRejected: number;
 peerAuthorityOpsRejected: number;
}

type CounterKey = keyof OpCounters;

function emptyCounters(): OpCounters {
 return {
  opsApplied: 0, opsRejected: 0, opsInvalid: 0, opsSkipped: 0, validOpsDiscarded: 0,
  closeOpsRejectedNoEvidence: 0, textOnlyConstraintOpsRejected: 0, supersedeOpsRejected: 0, userDecisionOpsRejected: 0, reopenOpsRejected: 0,
  originChangeOpsRejected: 0, peerAuthorityOpsRejected: 0,
 };
}

export function emptyBlock(): ContinuityBlock {
 return { v: 1, gen: 0, seq: 1, goal: null, cover: { from: "", to: "" }, entries: [] };
}

const KIND_LETTER: Record<BlockKind, string> = { constraint: "c", decision: "d", issue: "i" };

const KINDS: ReadonlySet<unknown> = new Set(Object.keys(KIND_LETTER));
const STATUSES: ReadonlySet<unknown> = new Set<BlockEntry["status"]>(["open", "closed", "superseded"]);
const ORIGINS: ReadonlySet<unknown> = new Set<BlockEntry["origin"]>(["user", "peer", "model", "observed"]);
const integer = (value: unknown): boolean => typeof value === "number" && Number.isInteger(value);
const textList = (value: unknown): boolean => Array.isArray(value) && value.every((item) => typeof item === "string");
// A field the engine clears by assignment (closedGen, by) stays present with no value.
const optionalText = (value: unknown): boolean => value === undefined || typeof value === "string";

function isBlockEntry(value: unknown, ids: Set<string>): value is BlockEntry {
 if (!value || typeof value !== "object") return false;
 const entry = value as Record<string, unknown>;
 if (typeof entry.id !== "string" || !entry.id || ids.has(entry.id)) return false;
 ids.add(entry.id);
 return KINDS.has(entry.kind) && STATUSES.has(entry.status) && ORIGINS.has(entry.origin)
  && typeof entry.text === "string" && textList(entry.ev)
  && integer(entry.gen) && integer(entry.born)
  && optionalText(entry.rejected) && optionalText(entry.sig) && optionalText(entry.by) && optionalText(entry.from) && optionalText(entry.messageId)
  && (entry.closedGen === undefined || integer(entry.closedGen));
}

function isRecentItem(value: unknown): value is BlockRecentItem {
 if (!value || typeof value !== "object") return false;
 const item = value as Record<string, unknown>;
 return (item.kind === "done" || item.kind === "said") && typeof item.text === "string" && integer(item.gen)
  && optionalText(item.from) && optionalText(item.messageId) && optionalText(item.issueId) && (item.by === undefined || (typeof item.by === "string" && RECENT_SOURCES.has(item.by)))
  && (item.origin === undefined || item.origin === "peer" || item.origin === "user");
}
const RECENT_SOURCES = new Set(["nominated", "filled", "rules", "outcome", "file"]);

/**
 * Whether a value stored as details.block is a block this engine can read. The
 * branch is foreign input: findBase passes over a compaction entry whose block
 * is not a readable one instead of reading it, and the run continues from an
 * older block or a legacy state. The history is not judged here: a block is kept whatever its lines hold, and the
 * lines that cannot be read are dropped when the block is adopted.
 */
export function isBlockRecord(value: unknown): value is ContinuityBlock {
 if (!value || typeof value !== "object") return false;
 const block = value as Record<string, unknown>;
 const cover = block.cover as { from?: unknown; to?: unknown } | null;
 if (block.v !== 1 || !integer(block.gen) || !integer(block.seq)) return false;
 if (block.goal !== null && typeof block.goal !== "string") return false;
 if (!cover || typeof cover.from !== "string" || typeof cover.to !== "string") return false;
 if (!Array.isArray(block.entries)) return false;
 const ids = new Set<string>();
 if (!block.entries.every((entry) => isBlockEntry(entry, ids))) return false;
 if (block.notes !== undefined && !textList(block.notes)) return false;
 if (block.recent !== undefined && !Array.isArray(block.recent)) return false;
 // The counter must stay past every id the block holds: the next entry would otherwise reuse one.
 const largest = block.entries.reduce((max, entry) => Math.max(max, Number(/\d+$/.exec(entry.id)?.[0] ?? 0)), 0);
 return (block.seq as number) > largest;
}

const historyOnly = (kind: BlockKind, source: Sourced) =>
 (kind === "decision" && source.origin === "model" && HISTORY_SUMMARY_RE.test(source.text))
 || (source.origin !== "peer" && (kind === "issue" ? !!observation(source.text)
  : kind === "decision" ? pastDecision(source.text) : transient(source.text)));

/** Filter the active projection, never rewrite earlier session entries. */
export function adoptBlock(block: ContinuityBlock): ContinuityBlock {
 // An existing issue can be pinned. Its title alone cannot dismiss it.
 const stale = (entry: BlockEntry) => entry.kind !== "issue" && entry.status === "open" && historyOnly(entry.kind, entry);
 const keepRecent = (item: BlockRecentItem) => isRecentItem(item) && (item.kind !== "done" || !observation(item.text));
 if (block.recent?.some(item => !keepRecent(item))) block = { ...block, recent: block.recent.filter(keepRecent) };
 const past = block.entries.filter(stale);
 if (block.goal && (transient(block.goal) || (past.length && !goalPreview(block, Infinity)))) block = { ...block, goal: null };
 if (past.length) {
  const recent = [...(block.recent ?? [])];
  for (const entry of past) {
   if (entry.sourceMismatch || observation(entry.text) || HISTORY_SUMMARY_RE.test(entry.text)) continue;
   const text = storedQuote(entry.text);
   if (recent.some(item => item.text === text)) continue;
   if (entry.origin === "user" && entry.ev.length) recent.push({ kind: "said", origin: "user", text, gen: entry.gen, by: "filled" });
   else recent.push({ kind: "done", text: "Past approval, not current permission: " + text, gen: entry.gen, by: "outcome" });
  }
  block = { ...block, recent, entries: block.entries.filter(entry => !stale(entry)) };
 }
 return block;
}

export function foldRepeatedSentences(text: string, source: "assistant" | "quote" = "quote"): string {
 const sentences = text.split(/(?<=[.!?]) /);
 const kept: string[] = [];
 for (let i = 0; i < sentences.length;) {
  const start = i;
  const sentence = sentences[i++];
  while (i < sentences.length && sentences[i] === sentence) i++;
  const count = i - start;
  if (count === 1) {
   kept.push(sentence);
   continue;
  }
  const marker = " [repeated " + count + " times]";
  if (marker.length < (count - 1) * (sentence.length + 1)) kept.push(sentence + marker);
  else kept.push(...sentences.slice(start, i));
 }
 // One local abbreviation preserves the order of alternating results. Never introduce it in a quote.
 if (source === "assistant" && !text.includes("[repeat")) {
  const first = kept.findIndex((s, i) => s.length >= 40 && !s.includes("]") && kept.indexOf(s, i + 2) >= 0);
  if (first !== -1) {
   const sentence = kept[first];
   kept[first] = "[repeat: " + sentence + "]";
   for (let i = first + 2; i < kept.length; i++) if (kept[i] === sentence) kept[i] = "[repeat]";
  }
 }
 return kept.join(" ");
}

export function clipText(text: string, max: number): string {
 return text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text;
}

/** Don't present the start of a user's choice as a separate, less restrictive goal. */
export function goalPreview(block: ContinuityBlock, room: number, sources?: Iterable<BlockLiteral>): string {
 if (!block.goal || room <= 0 || transient(block.goal)) return "";
 const goal = oneLine(block.goal);
 const key = directiveKey(goal);
 if (!key) return "";
 for (const entry of block.entries) {
  if (entry.origin !== "user" || entry.kind === "issue") continue;
  const text = directiveKey(entry.text);
  if (text.startsWith(key) && (key !== text || goal.length > room || entry.status !== "open" || entry.sourceMismatch)) return "";
 }
 // The model may have picked the turn as a goal but not as a decision.
 if (sources) for (const source of sources) {
  if (source.origin !== "user" || source.parent) continue;
  const text = directiveKey(source.text);
  if (key === text || !text.startsWith(key)) continue;
  // Check what the budget would hide, not unrelated sentences already inside it.
  if (needsWholeTurn(source.text) || /\s/u.test(text.slice(room))) return "";
 }
 return clipText(goal, room);
}

/** The window index a model-cited m<i> refers to, or null. */
function messageIndex(ref: string): number | null {
 const match = /^m(\d+)$/.exec(ref);
 return match ? Number(match[1]) : null;
}

export function evIndexesOf(op: { ev?: string[] }, ctx: EvidenceContext): number[] {
 const refs = Array.isArray(op.ev) ? op.ev : [];
 const out: number[] = [];
 for (const ref of refs) {
  if (typeof ref !== "string") continue;
  // A fact is cited by its id in the input and resolves to the message that carries it.
  const index = messageIndex(ref) ?? ctx.factMessages.get(ref) ?? null;
  if (index !== null && index < ctx.entryIds.length) out.push(index);
 }
 return out;
}

const statusRefs = /^((?:[\w.-]+ ){1,3}(?:failed|passed|ok) at )(m\d+(?:(?:, | and | ve )m\d+)*)(?=[.,;:]?(?:\s|$))/;

const SOURCE_GONE = "[source unavailable]";
/** Quoted text and a labelled example or output, which stay as written; a citation list in parentheses; or window numbers after at, in or from. */
const windowRefs = /\x60[^\x60]*\x60|"[^"]*"|'[^']*'|(?:[Oo]utput|OUTPUT|[Ee]xample|EXAMPLE|[Öö]rnek|ÖRNEK|[Çç]ıktı(?:sı)?|ÇIKTI(?:SI)?): .*|(?<=\s)\(([mo]\d+(?:, [mo]\d+)*)\)(?=[.,;:]|$)|(?<=(?:^|[\s(])(?:at|in|from) )(m\d+(?:(?:, | and | ve |[-/])m\d+)*)(?=[.,;:)]?(?:\s|$))/g;

// Window ids get reused. Label model citations without adding evidence or touching literal examples.
function sessionRefs(text: string, cited: ReadonlySet<number>, ctx: EvidenceContext) {
 if (!/\b[mo]\d+\b/.test(text) || fileTask(text)) return text;
 const index = (ref: string) => messageIndex(ref) ?? ctx.factMessages.get(ref) ?? -1;
 const reference = (ref: string) => {
  const at = index(ref);
  const id = cited.has(at) && ctx.entryIds[at];
  return id && /^[\w.:-]{1,48}$/.test(id) && ctx.scrub(id) === id ? "entry:" + id : SOURCE_GONE;
 };
 return text.replace(statusRefs, (_, prefix: string, refs: string) => prefix + refs.replace(/m\d+/g, reference))
  .replace(windowRefs, (match, refs?: string, located?: string) => {
   if (located) {
    const bound = located.replace(/m\d+/g, reference);
    return bound.includes("entry:") ? bound : SOURCE_GONE;
   }
   if (!refs || !refs.split(", ").some(ref => cited.has(index(ref)))) return match;
   return match.replace(/[mo]\d+/g, reference);
  });
}

function onlyResolvedFailures(ev: string[] | undefined, ctx: EvidenceContext, task: string | undefined): boolean {
 return Array.isArray(ev) && ev.length > 0 && ev.every(ref => {
  const retry = ctx.resolvedFailures.get(ref);
  return retry !== undefined && !!task && ctx.supportsCompletion(retry, task);
 });
}

function lastCitationIndex(item: { ev?: string[] }, ctx: EvidenceContext): number {
 return evIndexesOf(item, ctx).reduce((last, index) => Math.max(last, index), -1);
}

const userDecision = (entry: BlockEntry) => entry.kind === "decision" && entry.origin === "user";

export function decisionOrigin(entry: BlockEntry): BlockOrigin | undefined {
 if (userDecision(entry) && (!entry.wholeTurnId || !entry.ev.includes(entry.wholeTurnId))) return;
 return entry.origin;
}

export function decisionNotice(entry: BlockEntry): string | undefined {
 if (entry.sourceMismatch === true && !decisionOrigin(entry)) return "Decision withheld: verify the original message [" + entry.id + "]";
}

function lastStoredIndex(entry: BlockEntry, ctx: EvidenceContext): number {
 // A carried decision may have been reaffirmed without a duplicate add.
 let last = entry.wholeTurnId && decisionOrigin(entry) === "user" ? ctx.latestUserTurn.get(entry.wholeTurnId) ?? -1 : -1;
 for (const id of entry.ev) {
  const index = ctx.entryIds.indexOf(id);
  if (entry.origin === "user" && entry.kind === "constraint") last = Math.max(last, ctx.latestUserTurn.get(id) ?? -1);
  if (index > last && (!userDecision(entry) || ctx.isUser(index))) last = index;
 }
 return last;
}

/** Only a later cited user turn or success of the same operation can resolve a failure. */
function unresolvedAttempt(indexes: number[], ctx: EvidenceContext, claim: string, proof: UserEvidence): boolean {
 if (!indexes.length) return false;
 const latest = new Map<string, number>();
 let lastUser = -1;
 for (const i of indexes) {
  const sig = ctx.resultSignatures.get(i);
  if (sig !== undefined) latest.set(sig, Math.max(i, latest.get(sig) ?? -1));
  else if (ctx.isUser(i) && ctx.supportsCompletion(i, claim, proof)) lastUser = Math.max(lastUser, i);
 }
 for (const [sig, i] of latest) {
  if ((ctx.openFailures.get(sig) ?? -1) > Math.max(i, lastUser)) return true;
  if (i <= lastUser) continue;
  if (ctx.failedResults.has(i) && !indexes.includes(ctx.resolvedFailures.get("m" + i) ?? -1)) return true;
 }
 return false;
}

function doneVerdict(item: ProgressItem, ctx: EvidenceContext) {
 const indexes = evIndexesOf(item, ctx);
 if (unresolvedAttempt(indexes, ctx, item.t, item)) return null;
 let at = -1;
 let latest = -1;
 for (const i of indexes) {
  latest = Math.max(latest, i);
  if (!ctx.failedResults.has(i) && ctx.supportsCompletion(i, item.t, item)) at = Math.max(at, i);
 }
 return { indexes, at, latest };
}

// Whitespace inside a path or test filter can distinguish two tasks.
const taskKey = (text: string) => /['"\x60]/.test(text) || fileTask(text) ? text.trim() : oneLine(text);

function pendingKey(text: string) {
 const file = fileTask(text);
 return file && file.count === undefined ? fileKey(file.name, file.path) : taskKey(text);
}

/** A later request can legitimately repeat a completed task. */
export function currentProgress(block: ContinuityBlock, output: ReducerOutput, ctx: EvidenceContext, messages: readonly LlmMessage[]) {
 const resolved = new Map<string, number>();
 const active = new Set<string>();
 const record = (key: string, at: number) => {
  resolved.set(key, Math.max(at, resolved.get(key) ?? -1));
 };
 // A reducer may split one task's failed attempt and reported retry across sections.
 const failures = new Map<string, number[]>();
 for (const item of output.inFlight) {
  if (onlyResolvedFailures(item.ev, ctx, item.t)) continue;
  const failed = evIndexesOf(item, ctx).filter(i => ctx.failedResults.has(i));
  if (failed.length) {
   const key = pendingKey(item.t);
   failures.set(key, [...(failures.get(key) ?? []), ...failed]);
  }
 }
 const outstanding = new Set(block.entries.filter(e => e.kind === "issue" && e.status === "open" && e.sig).map(e => pendingKey(e.text)));
 const reports = new Set<number>();
 let confirmedAt = -1;
 const done: { item: ProgressItem; at: number }[] = [];
 for (const group of Map.groupBy(output.done, item => taskKey(item.t)).values()) {
  let item = group[0];
  const key = pendingKey(item.t);
  if (outstanding.has(key)) continue;
  if (group.length > 1) {
   // Merge citations, never borrow proof fields from a row that did not cite the confirmation.
   let at = -1;
   let proof: UserEvidence | undefined;
   for (const row of group) {
    if (row.intent !== "confirm") continue;
    for (const i of evIndexesOf(row, ctx)) {
     if (i > at && ctx.isUser(i) && ctx.supportsCompletion(i, row.t, row)) {
      at = i;
      proof = row;
     }
    }
   }
   item = { t: item.t, s: item.s, ...proof, ev: group.flatMap(row => Array.isArray(row.ev) ? row.ev : []) };
  }
  const verdict = doneVerdict(item, ctx);
  if (!verdict) continue;
  const pendingFailures = failures.get(key);
  if (pendingFailures && unresolvedAttempt([...pendingFailures, ...verdict.indexes], ctx, item.t, item)) continue;
  for (const i of verdict.indexes) if (messages[i]?.role === "assistant") reports.add(i);
  if (verdict.at >= 0) {
   record(key, verdict.at);
   // A counted edit also proves the plain action, never the reverse.
   const file = fileTask(item.t);
   if (file?.count && !ctx.isUser(verdict.at)) record(fileKey(file.name, file.path), verdict.at);
  }
  confirmedAt = Math.max(confirmedAt, verdict.at);
  // An unconfirmed report can still be dated for display without cancelling work.
  done.push({ item: { ...item, supported: verdict.at >= 0 }, at: verdict.at < 0 ? verdict.latest : verdict.at });
 }
 // History keeps the newest ties from the tail; the summary lists newest first.
 const recentDone = done.sort((a, b) => a.at - b.at).map(({ item }) => item);
 done.sort((a, b) => b.at - a.at);
 for (const entry of block.entries) {
  if (entry.kind !== "issue") continue;
  if (entry.status === "open") active.add(pendingKey(entry.text));
  else if (entry.status === "closed" && entry.closedGen === block.gen) {
   // Without a dated closure (e.g. a dismissal), only an open issue establishes a recurrence.
   const at = lastStoredIndex(entry, ctx);
   record(pendingKey(entry.text), at < 0 ? ctx.entryIds.length : at);
  }
 }
 for (const item of output.inFlight) if (onlyResolvedFailures(item.ev, ctx, item.t)) record(pendingKey(item.t), lastCitationIndex(item, ctx));
 // A new request need not have a second, dated inFlight row.
 if (resolved.size) for (const text of [...output.next, ...output.inFlight.map(item => item.t)]) {
  const task = fileTask(text);
  if (!task) continue;
  const key = pendingKey(text);
  const at = resolved.get(key);
  if (at === undefined || active.has(key)) continue;
  for (let i = messages.length - 1; i > at; i--) {
   if (!ctx.isUser(i) || phraseIndex(extractText(messages[i].content), task.path) < 0) continue;
   active.add(key);
   break;
  }
 }
 // A redacted match can protect open work, never prove two tasks were both completed.
 const stillOpen = (key: string) => active.has(key) || (active.size > 0 && active.has(pendingKey(ctx.scrub(key))));
 const pending = output.inFlight.filter(item => {
  const key = pendingKey(item.t);
  const at = resolved.get(key);
  return at === undefined || lastCitationIndex(item, ctx) > at || stillOpen(key);
 });
 // A newer result alone cannot retire a proposal. Require a subsequent plan and never guess between siblings.
 const proposals = new Map<number, ProgressItem | null>();
 let movedOn = false;
 if (reports.size && confirmedAt >= 0) {
  for (const item of pending) {
   for (const index of evIndexesOf(item, ctx)) {
    if (item.s === "planned" && index > confirmedAt) movedOn = true;
    if (index >= confirmedAt || !reports.has(index)) continue;
    const sole = item.s === "planned" && item.ev?.length === 1 && !proposals.has(index);
    proposals.set(index, sole ? item : null);
   }
  }
 }
 const earlier = new Set<string>();
 const inFlight = pending.filter(item => {
  if (!movedOn || proposals.get(lastCitationIndex(item, ctx)) !== item || stillOpen(pendingKey(item.t))
   || !ctx.supportsCompletion(confirmedAt, item.t)) return true;
  earlier.add(taskKey(item.t));
  return false;
 });
 for (const item of inFlight) {
  active.add(pendingKey(item.t));
  earlier.delete(taskKey(item.t));
 }
 const next = output.next.filter(step => {
  const key = pendingKey(step);
  return (!resolved.has(key) && !earlier.has(taskKey(step))) || stillOpen(key);
 });
 // A next step has no ev of its own. Only borrow references from the exact issue it names.
 const bindStep = (text: string) => {
  if (!/\b[mo]\d+\b/.test(text)) return text;
  const cited = new Set<number>();
  const prefix = statusRefs.exec(text)?.[1];
  for (const op of output.ops) {
   if (!("text" in op) || !op.text || ("kind" in op && op.kind !== "issue")) continue;
   if (op.text === text) {
    for (const index of evIndexesOf(op, ctx)) cited.add(index);
   } else if (prefix && op.text.startsWith(prefix)) {
    const index = messageIndex(op.text.slice(prefix.length));
    if (index !== null && evIndexesOf(op, ctx).includes(index)) cited.add(index);
   }
  }
  return sessionRefs(text, cited, ctx);
 };
 const bind = (item: ProgressItem) => sessionRefs(item.t, new Set(evIndexesOf(item, ctx)), ctx);
 for (const item of recentDone) if (!item.supported) item.t = bind(item);
 return {
  done: done.map(({ item }) => item), recentDone, inFlight: inFlight.map(item => ({ ...item, t: bind(item) })),
  next: next.map(bindStep), blocker: output.blocker && bindStep(output.blocker), earlier,
 };
}

type Sourced = { text: string; origin: BlockOrigin; entryId?: string; from?: string; messageId?: string; role?: BlockLiteral["role"] };

function storedText(text: string, kind: "decision" | "issue" | "rejected", scrub: (text: string) => string): string {
 return scrub(clipText(text, kind === "rejected" ? REJECTED_CAP : ENTRY_TEXT_CAP));
}

// Match the entire reply: even a short condition after "yes" can change a rule.
export function isAcknowledgement(text: string): boolean {
 const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.join(" ");
 if (!words) return true;
 const rest = words.replace(/^(?:(?:ok|okay|yes|thanks|thank you|got it|sounds good|sure|approved|lgtm|continue|tamam(?:d[ıi]r)?|evet|peki|teşekkürler|onayl[ıi]yorum|kanka)(?: |$))+/, "");
 if (!rest || /^(?:go ahead|proceed)(?: with your (?:plan|suggestion))?$/.test(rest)) return true;
 return /^(?:devam edelim|[öo]nerilerini uygulayal[ıi]m|(?:[öo]nerin do[ğg]rultusunda|[öo]nerdi[ğg]in s[ıi]ra\p{L}{0,5}) \p{L}?ilerley(?:elim|eilm)\p{L}?)$/u.test(rest);
}

function isTransientRequest(text: string): boolean {
 if (isAcknowledgement(text)) return true;
 const task = oneLine(text);
 return /^(?:please )?(?:edit|update|revise|rewrite) (?:the )?(?:readme|changelog|[\w./-]+\.\w+)[.!]?$/i.test(task)
  || /^(?:readme|changelog|[\w./-]+\.\w+)(?:['’]y?[iıuü])? (?:de |da )?(?:g[üu]ncelle(?:yelim)?|update edelim)(?: lütfen| kanka)?[.!]?$/iu.test(task);
}

/** A complete request can still be rejected by applyOps for stale or unauthorized evidence. */
export function isCompleteOp(op: BlockOp, literals?: EvidenceContext["literals"]): boolean {
 if (op.op === "add") {
  if (!KINDS.has(op.kind)) return false;
  const quoted = op.lit && (!literals || literals.has(op.lit));
  return Boolean(quoted || (op.kind !== "constraint" && op.text?.trim()));
 }
 if (!("id" in op) || !op.id?.trim()) return false;
 if (op.op === "update") return Boolean(op.text?.trim() || op.lit || op.rejected || op.ev?.length);
 if (op.op === "supersede" && op.kind !== undefined && !KINDS.has(op.kind)) return false;
 return (op.op === "close" || op.op === "reopen" || op.op === "supersede") && !!op.ev?.length;
}

function entryText(op: BlockOp, ctx: EvidenceContext): Sourced | undefined {
 const literal = "lit" in op && op.lit ? ctx.literals.get(op.lit) : undefined;
 // A citation can bind this operation to a different occurrence of a shared literal.
 if (literal) return { ...literal };
 const text = "text" in op && typeof op.text === "string" ? op.text.trim() : "";
 return text ? { text, origin: "model" } : undefined;
}

/**
 * Apply the reducer's ops in order. Mutates `block` (a copy of the base) and
 * returns the counters; `block.gen` is the generation being written.
 */
export function applyOps(block: ContinuityBlock, out: ReducerOutput, ctx: EvidenceContext, peerSources = new Map<string, number>()) {
 const counters = emptyCounters();
 // Ops the validator dropped are counted here, with the ones the applier cannot use.
 counters.opsInvalid += out.droppedOps ?? 0;
 const ops = Array.isArray(out.ops) ? out.ops : [];
 const byId = new Map(block.entries.map((entry) => [entry.id, entry]));
 const actions = ops.slice(0, OPS_CAP);
 const refused = resolveUserChanges(actions, byId, ctx);
 const observations = new Set<string>();
 const active = (text: string) => {
  const state = observation(text);
  if (state) observations.add(state);
  return !state;
 };
 const lastEvidence = (entry: BlockEntry) => Math.max(lastStoredIndex(entry, ctx), peerSources.get(entry.id) ?? -1);
 /** H4: one cited message must be both later than the entry's last evidence and have the authority over it (H5). */
 const laterAuthority = (entry: BlockEntry, indexes: number[], op?: BlockOp) => {
  const last = lastEvidence(entry);
  return indexes.some((index) => {
   if (index <= last) return false;
   if (ctx.isUser(index)) {
    if (entry.origin === "peer" && entry.kind === "constraint" && op?.op === "close") {
     return withdrawsPeerRequest(entry, op, index, ctx);
    }
    return true;
   }
   const sender = ctx.peerSender(index, entry.from);
   return entry.origin === "peer" && sender !== null && sender === entry.from;
  });
 };
 const bump = (key: CounterKey) => { counters[key]++; };
 // A map span or sentence ID may omit a condition in the same user turn.
 const wholeUserChoice = (op: BlockOp, source?: Sourced, previous?: BlockEntry) => {
  const index = ctx.entryIds.indexOf(source?.entryId ?? "");
  // A mapped prefix may share a literal ID with a different, complete turn.
  const cited = evIndexesOf(op, ctx).reduce((last, i) => i > last && ctx.isUser(i) ? i : last, -1);
  const prior = previous && userDecision(previous) ? lastEvidence(previous) : -1;
  if (source?.origin === "user" && source.role === "constraint" && index > prior && ctx.isUser(index, source.text)) {
   if (cited < 0 && !ctx.ambiguousUserText.has(source.text)) return true;
   const id = ctx.entryIds[cited];
   if (id && cited > prior && ctx.isUser(cited, source.text)) {
    const latest = ctx.latestUserTurn.get(id);
    if (latest !== undefined) source.entryId = ctx.entryIds[latest] ?? id;
    return true;
   }
  }
  bump("userDecisionOpsRejected");
  return false;
 };
 const openEntries = (kind: BlockKind) => block.entries.filter((entry) => entry.kind === kind && entry.status === "open");
 const appendEv = (entry: BlockEntry, op: BlockOp, source?: Sourced) => {
  const ids = new Set(entry.ev);
  for (const index of evIndexesOf(op, ctx)) {
   const id = ctx.entryIds[index];
   if (id && (!userDecision(entry) || (!source && ctx.isUser(index)))) ids.add(id);
  }
  // User rules retain their source. Peer requests need its date only in this window.
  if (source?.origin === "user" && source.entryId && ctx.entryIds.includes(source.entryId)) {
   ids.add(source.entryId);
   if (userDecision(entry)) entry.wholeTurnId = source.entryId;
   if (entry.sourceMismatch && ctx.isUser(ctx.entryIds.indexOf(source.entryId), source.text)) delete entry.sourceMismatch;
  }
  if (source?.origin === "peer" && entry.origin === "peer") {
   const at = ctx.entryIds.indexOf(source.entryId ?? "");
   peerSources.set(entry.id, at < 0 ? ctx.entryIds.length : Math.max(at, peerSources.get(entry.id) ?? -1));
  }
  entry.ev = [...ids];
 };

 // A prefix can authorize the very action the final clause forbids.
 const wholeText = (source: Sourced, label: string) => {
  const text = ctx.scrub(source.text);
  if (text.length <= CONSTRAINT_STORE_CAP) return text;
  const note = label + " over " + CONSTRAINT_STORE_CAP + " characters not applied. Check the source message.";
  const notes = block.notes ??= [];
  if (!notes.includes(note)) notes.unshift(note);
 };
 const validatedText = (op: BlockOp, kind: BlockKind, source: Sourced | undefined, previous?: BlockEntry) => {
  const literal = op.lit ? ctx.literals.get(op.lit) : undefined;
  if (literal?.partial || (literal?.parent && previous)) return;
  if (source && historyOnly(kind, source)) {
   active(source.text);
   return;
  }
  if (kind !== "issue" && source?.origin === "user") {
   if (isTransientRequest(source.text)) return;
   if (op.op === "add" && op.intent !== (literal?.parent ? "independent" : "standing")) return;
   if (previous && previous.origin !== "user" && previous.origin !== "peer") return;
   if (kind === "constraint") {
    const whole = literal?.parent ? ctx.literals.get(literal.parent) : literal;
    if (!whole || !ctx.isUser(ctx.entryIds.indexOf(whole.entryId), whole.text)) return;
    if (op.ev?.length && !evIndexesOf(op, ctx).some(index => ctx.isUser(index, whole.text))) return;
   }
  }
  if (((previous && userDecision(previous)) || (kind === "decision" && source?.origin === "user"))
   && !wholeUserChoice(op, source, previous)) return;
  if (kind === "decision") {
   if (source?.origin === "user") return wholeText(source, "Decision");
   if (source?.role || source?.origin === "peer") return;
  }
  if (kind === "issue" && source?.origin === "model" && !source.role && "text" in op && op.text) {
   return storedText(sessionRefs(source.text, new Set(evIndexesOf(op, ctx)), ctx), kind, ctx.scrub);
  }
  if (kind !== "constraint") return source && storedText(source.text, kind, ctx.scrub);
  if (source?.role !== "constraint" || (source.origin !== "user" && source.origin !== "peer")) {
   bump("textOnlyConstraintOpsRejected");
   return;
  }
  return wholeText(source, "Rule");
 };

 const failureSignature = (op: BlockOp) => {
  const cited = new Set(evIndexesOf(op, ctx));
  return ctx.facts.findLast(fact => fact.sig && fact.kind === "open" && cited.has(fact.m))?.sig;
 };
 const add = (op: Extract<BlockOp, { op: "add" }>) => {
  const source = entryText(op, ctx);
  const text = validatedText(op, op.kind, source);
  if (text === undefined || !source || refused.has(op)) return bump("opsRejected");
  if (op.kind === "constraint") {
   const key = taskKey(text);
   const twin = openEntries("constraint").find(entry => entry.sourceMismatch ? entry.text === text : taskKey(entry.text) === key);
   if (twin) {
    bump("opsSkipped");
    // Only a live user literal can take precedence over a peer or an imported model note.
    if (source.origin === "user" && twin.origin !== "user") {
     twin.origin = "user";
     twin.text = text;
     twin.gen = block.gen;
     delete twin.from;
     delete twin.messageId;
     peerSources.delete(twin.id);
    }
    if (source.origin === "user") appendEv(twin, op, source);
    return;
   }
  }
  // An issue opened from an observed failing run carries that run's signature.
  const sig = op.kind === "issue" ? failureSignature(op) : undefined;
  const rejected = op.rejected ? storedText(op.rejected, "rejected", ctx.scrub) : undefined;
  let twin = sig ? openEntries("issue").find(entry => entry.sig === sig) : undefined;
  // Identical clipped prefixes can conceal different choices or exceptions.
  if (!twin && op.kind !== "constraint" && !text.endsWith("…") && !rejected?.endsWith("…")) {
   const same = (entry: BlockEntry) => entry.kind === op.kind && entry.origin === source.origin
    && entry.from === source.from && entry.messageId === source.messageId && entry.text === text && entry.rejected === rejected
    && (!userDecision(entry) || !entry.wholeTurnId || ctx.latestUserTurn.get(entry.wholeTurnId) === ctx.latestUserTurn.get(source.entryId ?? ""));
   if (op.kind === "issue" && block.entries.some(entry => entry.closedGen === block.gen && same(entry)
     && (!sig || !entry.sig || sig === entry.sig) && lastCitationIndex(op, ctx) <= lastStoredIndex(entry, ctx))) return bump("opsSkipped");
   if (!sig) twin = block.entries.find(entry => entry.status === "open" && !entry.sig && same(entry));
  }
  if (twin) {
   bump("opsSkipped");
   twin.text = text;
   twin.gen = block.gen;
   appendEv(twin, op, source);
   return;
  }
  const entry: BlockEntry = {
   id: KIND_LETTER[op.kind] + block.seq++,
   kind: op.kind,
   text,
   status: "open",
   origin: source.origin,
   ev: [],
   ...(sig ? { sig } : {}),
   gen: block.gen,
   born: block.gen,
   ...(source.from ? { from: source.from } : {}),
   ...(source.messageId ? { messageId: source.messageId } : {}),
   ...(rejected ? { rejected } : {}),
  };
  appendEv(entry, op, source);
  block.entries.push(entry);
  byId.set(entry.id, entry);
  bump("opsApplied");
 };

 /** H3, H4, H5 for a close or a supersede; returns the entry or null after rejecting. */
 const authorisedEnd = (op: Extract<BlockOp, { op: "close" | "supersede" }>): BlockEntry | null => {
  const entry = byId.get(op.id);
  if (!entry || ctx.pinned?.has(entry.id)) {
   bump("opsRejected");
   return null;
  }
  if (entry.status !== "open") {
   if (op.op === "supersede") bump("opsRejected");
   return null;
  }
  const indexes = evIndexesOf(op, ctx).filter((index) => ctx.entryIds[index]);
  if (!indexes.length) {
   bump("closeOpsRejectedNoEvidence");
   bump("opsRejected");
   return null;
  }
  if (entry.kind === "issue") {
   const failure = entry.sig ? ctx.facts.findLast(fact => fact.kind === "open" && fact.sig === entry.sig) : undefined;
   const last = entry.sig ? failure?.m ?? -1 : lastStoredIndex(entry, ctx);
   // A later failure may replace the issue with another issue, but it cannot prove a fix.
   const staysOpen = op.op === "supersede" && (op.kind ?? entry.kind) === "issue";
   const evidence = ctx.failedResults.has(last) ? [...indexes, last] : indexes;
   const current = indexes.some(index => {
    if (failure ? index <= last : index < last) return false;
    if (staysOpen) return true;
    if (ctx.failedResults.has(index) || !ctx.supportsCompletion(index, entry.text, op, entry.sig)) return false;
    return !entry.sig || ctx.isUser(index) || ctx.resultSignatures.get(index) === entry.sig;
   });
   if (!current || (!staysOpen && unresolvedAttempt(evidence, ctx, entry.text, op))) {
    bump("opsRejected");
    return null;
   }
  }
  // A passing run can resolve a reported issue without releasing the peer's instructions.
  const fixed = op.op === "close" && entry.kind === "issue" && entry.origin === "peer" &&
   ctx.facts.some(fact => (fact.ok || fact.kind === "closed") && (entry.sig ? fact.sig === entry.sig : fact.nonReplyCommand) &&
    indexes.includes(fact.m) && fact.m > lastEvidence(entry));
  if (entry.kind === "constraint" || userDecision(entry) || (entry.origin === "peer" && !fixed)) {
   if (!laterAuthority(entry, indexes, op)) {
    bump(userDecision(entry) ? "userDecisionOpsRejected" : "supersedeOpsRejected");
    // H5: evidence from an agent_mesh message acted on an entry it has no authority over.
    if (indexes.some((index) => ctx.peerSender(index) !== null)) bump("peerAuthorityOpsRejected");
    bump("opsRejected");
    return null;
   }
  }
  return entry;
 };

 const close = (op: Extract<BlockOp, { op: "close" }>) => {
  const entry = authorisedEnd(op);
  if (!entry) return;
  entry.status = "closed";
  entry.closedGen = block.gen;
  appendEv(entry, op);
  entry.gen = block.gen;
  bump("opsApplied");
 };

 const supersede = (op: Extract<BlockOp, { op: "supersede" }>) => {
  const entry = authorisedEnd(op);
  if (!entry) return;
  const source = entryText(op, ctx);
  const kind = op.kind ?? entry.kind;
  const text = validatedText(op, kind, source ?? entry, entry);
  if (text === undefined) return bump("opsRejected");
  if (entry.kind === "constraint" && source?.entryId && !laterAuthority(entry, [ctx.entryIds.indexOf(source.entryId)])) return bump("opsRejected");
  const next: BlockEntry = {
   id: KIND_LETTER[kind] + block.seq++,
   kind,
   text,
   status: "open",
   origin: source?.origin ?? entry.origin,
   ev: [],
   gen: block.gen,
   born: block.gen,
   sig: kind === "issue" ? failureSignature(op) : undefined,
   from: (source ?? entry).from,
   messageId: (source ?? entry).messageId,
  };
  entry.status = "superseded";
  entry.closedGen = block.gen;
  entry.by = next.id;
  entry.gen = block.gen;
  appendEv(next, op, source);
  block.entries.push(next);
  byId.set(next.id, next);
  bump("opsApplied");
 };

 // An issue with a signature is reopened by its own error only. The error behind a cited error result is the error
 // fact naming that index: a closed fact's m is its successful retry and its from the error. A run is not an error.
 // A successful retry outranks a citation of the failure that preceded it.
 const unrelatedOrResolved = (entry: BlockEntry, indexes: number[]) => {
  const sig = entry.sig;
  if (!sig) return false;
  const known = ctx.facts.filter((fact) => (fact.kind === "open" || fact.kind === "closed") && fact.sig
   && indexes.some((index) => ctx.isErrorResult(index) && (fact.from ?? fact.m) === index));
  return known.length > 0 && !known.some((fact) => fact.sig === sig && fact.kind === "open");
 };
 const reopen = (op: Extract<BlockOp, { op: "reopen" }>) => {
  const entry = byId.get(op.id);
  const indexes = evIndexesOf(op, ctx);
  const evidenced = entry && !entry.by && entry.status === "closed" && entry.closedGen === block.gen - 1
   && !historyOnly(entry.kind, entry)
   && (entry.kind === "issue" ? indexes.some((index) => ctx.isErrorResult(index)) && !unrelatedOrResolved(entry, indexes) : laterAuthority(entry, indexes));
  if (!evidenced) {
   bump("reopenOpsRejected");
   return bump("opsRejected");
  }
  entry.status = "open";
  entry.closedGen = undefined;
  appendEv(entry, op);
  entry.gen = block.gen;
  (block.notes ??= []).push("reopened " + entry.id);
  bump("opsApplied");
 };

 const update = (op: Extract<BlockOp, { op: "update" }>) => {
  const entry = byId.get(op.id);
  if (!entry) return bump("opsRejected");
  const source = entryText(op, ctx);
  // H5: an update never changes the origin of an entry.
  if (source && (source.origin !== entry.origin || (entry.origin === "peer" && source.from !== entry.from))) {
   bump("originChangeOpsRejected");
   return bump("opsRejected");
  }
  if (source || userDecision(entry)) {
   const text = validatedText(op, entry.kind, source, entry);
   if (text === undefined) return bump("opsRejected");
   if (entry.kind === "constraint" && text !== entry.text && !laterAuthority(entry, [ctx.entryIds.indexOf(source?.entryId ?? "")])) return bump("opsRejected");
   if (entry.kind === "decision" && text !== entry.text) delete entry.rejected;
   entry.text = text;
  }
  if (typeof op.rejected === "string") entry.rejected = storedText(op.rejected, "rejected", ctx.scrub);
  appendEv(entry, op, source);
  entry.gen = block.gen;
  bump("opsApplied");
 };

 for (const op of actions) {
  if (!op || typeof op !== "object") { bump("opsInvalid"); continue; }
  // An entry is stored only under one of the engine's kinds. A kindless add, or a kind read off the
  // object's prototype (toString), would store an entry no section shows, no rule closes, and the
  // next generation's base validator refuses the whole block.
  const kind = (op as { kind?: unknown }).kind;
  if ((op.op === "add" || (op.op === "supersede" && kind !== undefined)) && !KINDS.has(kind)) {
   bump("opsInvalid");
   continue;
  }
  if ((op.op === "add" || op.op === "supersede") && (op.kind ?? byId.get(op.id)?.kind) === "issue"
    && onlyResolvedFailures(op.ev, ctx, entryText(op, ctx)?.text)) {
   bump("opsSkipped");
   continue;
  }
  const target = "id" in op ? byId.get(op.id) : undefined;
  if (op.op === "update" && target && target.status !== "open") {
   bump("opsSkipped");
   continue;
  }
  const userTarget = target?.origin === "user" && target.kind !== "issue";
  if (userTarget && !ctx.targets.has(target.id)) refused.add(op);
  const before = counters.opsApplied;
  if (op.op !== "add" && refused.has(op)) {
   if (target && userDecision(target)) bump("userDecisionOpsRejected");
   else if (op.op === "reopen") bump("reopenOpsRejected");
   else if (op.op === "close" || op.op === "supersede") bump("supersedeOpsRejected");
   if (op.op === "close" || op.op === "supersede") {
    const indexes = evIndexesOf(op, ctx);
    if (!indexes.some(i => ctx.entryIds[i])) bump("closeOpsRejectedNoEvidence");
    if (indexes.some(i => ctx.peerSender(i) !== null)) bump("peerAuthorityOpsRejected");
   }
   bump("opsRejected");
  } else if (op.op === "add") add(op);
  else if (op.op === "close") close(op);
  else if (op.op === "reopen") reopen(op);
  else if (op.op === "update") update(op);
  else if (op.op === "supersede") supersede(op);
  else bump("opsInvalid");
  if (userTarget && counters.opsApplied === before) refused.add(op);
 }
 counters.validOpsDiscarded += Math.max(0, ops.length - OPS_CAP);
 if (ops.length > OPS_CAP) (block.notes ??= []).push("ops over cap: " + (ops.length - OPS_CAP) + " valid ops not applied");
 return { counters, observations, output: groundedNarrative(out, refused, ctx.literals, active) };
}

const HASH_RE = /\b(?=[0-9a-f]*[0-9])(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/gi;

/** The identifiers a text carries: commit hashes and file references, each once, in order of appearance. */
export function quotableLiterals(text: string): string[] {
 const found: Array<{ value: string; at: number }> = [];
 for (const match of text.matchAll(HASH_RE)) found.push({ value: match[0], at: match.index });
 let from = 0;
 for (const ref of extractFileRefs(text)) {
  const at = text.indexOf(ref, from);
  if (at < 0) continue;
  from = at + ref.length;
  found.push({ value: ref, at });
 }
 return [...new Set(found.sort((a, b) => a.at - b.at).map(item => item.value))];
}

const COMPRESSED_RE = /^ \[… \d+ chars\](?: |$)/;

const storedQuote = (text: string) => clipText(oneLine(text), SAID_CHARS);

export function quoteForms(text: string): string[] {
 const quote = storedQuote(text);
 return [quote, clipText(quote, OLD_RULES_HEAD), compressQuote(quote)];
}

/** An older generation's quote: its head, a marked elision, then the identifiers the head cut off. */
function compressQuote(text: string): string {
 if (text.length <= OLD_SAID_HEAD || COMPRESSED_RE.test(text.slice(OLD_SAID_HEAD))) return text;
 const literals = quotableLiterals(text).slice(0, OLD_SAID_LITERALS);
 return text.slice(0, OLD_SAID_HEAD) + " [… " + (text.length - OLD_SAID_HEAD) + " chars]" + (literals.length ? " " + literals.join(" ") : "");
}

const recentCost = (item: BlockRecentItem) => estimateTokens(item.text) + RECENT_LINE_TOKENS;

/** The most identifiers first, the newest first among equals. */
function rankByLiterals(texts: readonly string[]): number[] {
 return texts.map((text, index) => ({ index, literals: quotableLiterals(text).length }))
  .sort((a, b) => b.literals - a.literals || b.index - a.index).map((entry) => entry.index);
}

const ticketRefs = (text: string) => text.match(/(?<![\p{L}\p{N}_/#-])#[1-9]\d*(?![\p{L}\p{N}_])/gu) ?? [];

// A text or local ticket match is a display hint, never evidence of closure.
export function openWork(block: ContinuityBlock) {
 const ids = new Set<string>();
 const names = new Map<string, string>();
 const tickets = new Map<string, string>();
 for (const entry of block.entries) {
  if (entry.kind !== "issue" || entry.status !== "open") continue;
  ids.add(entry.id);
  names.set(taskKey(entry.text), entry.id);
  for (const ref of ticketRefs(entry.text)) tickets.set(ref, entry.id);
 }
 return (text: string, issueId?: string) => {
  if (issueId && ids.has(issueId)) return issueId;
  const exact = names.get(taskKey(text));
  if (exact || !tickets.size) return exact;
  for (const ref of ticketRefs(text)) if (tickets.has(ref)) return tickets.get(ref);
 };
}

/** Keep identifiers with their outcome; making room for one can displace another further left. */
export function boundedOutcome(raw: string, limit = ENTRY_TEXT_CAP): string {
 const text = taskKey(raw).replace(/[\r\n]+/g, " ");
 if (text.length <= limit) return text;
 if (limit === ENTRY_TEXT_CAP && !ticketRefs(text).length) return clipText(text, limit);
 const refs = (s: string) => [...quotableLiterals(s), ...ticketRefs(s)];
 const ids = refs(text);
 // Keep the full prefix unless cutting a token would invent a different file or hash.
 const prefix = (length: number) => {
  const part = text.slice(0, length);
  if (refs(part).every((id) => ids.includes(id))) return part;
  return part.slice(0, Math.max(part.lastIndexOf(" "), part.lastIndexOf("/") + 1));
 };
 const headAt = (length: number) => {
  const space = text.lastIndexOf(" ", length);
  return space > 0 ? text.slice(0, space) : prefix(length);
 };
 let head = headAt(limit);
 const label = " … refs:";
 let tail = "";
 for (const id of ids.reverse()) {
  if (refs(head).includes(id)) continue;
  tail = " " + id + tail;
  const room = limit - label.length - tail.length;
  if (room <= 0) return prefix(limit - 1).trimEnd() + "…";
  head = headAt(room);
 }
 return tail ? head + label + tail : prefix(limit);
}

/**
 * Generations older than the newest two keep their two best outcomes, their rules quote, and one other quote: the
 * one with the most identifiers. A rules quote is never evicted here: promotion to constraints is the path that
 * failed on C1, so history has to carry rules deeper than two generations. The token trim still bounds it.
 */
function ageRecent(block: ContinuityBlock): void {
 const recent = block.recent;
 if (!recent) return;
 for (const gen of new Set(recent.map((item) => item.gen))) {
  if (gen > block.gen - FULL_GENS) continue;
  const outcomes = recent.filter((item) => item.kind === "done" && item.gen === gen);
  const kept = new Set(rankByLiterals(outcomes.map((item) => item.text)).slice(0, OLD_DONE_KEPT));
  outcomes.forEach((item, index) => {
   if (kept.has(index)) item.text = boundedOutcome(item.text, OLD_DONE_CHARS);
   else recent.splice(recent.indexOf(item), 1);
  });
  const said = recent.filter((item) => item.kind === "said" && item.gen === gen);
  // A nomination takes precedence in the stored label, not in the aging policy.
  const named = said.filter((item) => item.by === "nominated");
  const rules = said.find((item) => item.by === "rules") ?? named[rulesIndex(named)];
  if (rules) rules.text = clipText(rules.text, OLD_RULES_HEAD);
  const quotes = said.filter((item) => item !== rules);
  let keep = quotes.length - 1;
  for (let index = quotes.length - 2; index >= 0; index--) {
   if (quotableLiterals(quotes[index].text).length > quotableLiterals(quotes[keep].text).length) keep = index;
  }
  if (keep >= 0) quotes[keep].text = compressQuote(quotes[keep].text);
  for (const item of quotes) if (item !== quotes[keep]) recent.splice(recent.indexOf(item), 1);
 }
}

/** The history fits its token cap: quotes go before outcomes, the oldest generation first. */
function trimRecent(block: ContinuityBlock): void {
 const recent = block.recent;
 if (!recent) return;
 let used = recent.reduce((sum, item) => sum + recentCost(item), 0);
 if (used <= RECENT_TOKENS) return;
 const order = recent.map((item, index) => ({ item, index }))
  .sort((a, b) => Number(a.item.kind === "done") - Number(b.item.kind === "done") || a.item.gen - b.item.gen || a.index - b.index);
 for (const { item } of order) {
  used -= recentCost(item);
  recent.splice(recent.indexOf(item), 1);
  if (used <= RECENT_TOKENS) break;
 }
}

/** The words a rule is written with, as whole phrases in any casing. */
const DIRECTIVE_RE = /\b(?:must not|must|shall|should not|should|never|always|do not|don'?t|does not|read[- ]only|required|forbidden|prohibited|not allowed|ensure|make sure)\b/gi;

/** Prefer the densest rules quote, newest on ties. */
function rulesIndex(quotes: readonly { text: string }[]): number {
 let best = 0;
 let rule = -1;
 quotes.forEach(({ text }, index) => {
  const density = (text.match(DIRECTIVE_RE)?.length ?? 0) / Math.max(1, text.length);
  if (density > 0 && density >= best) {
   best = density;
   rule = index;
  }
 });
 return rule;
}

/**
 * The quotes of a generation. One slot is held for the message written most densely as rules, when any carries a
 * directive marker; the others go to the ones the reducer nominated, then by worth (the most identifiers first,
 * the newest first among equals), up to the cap, stored in window order.
 */
export function selectQuotes(said: ReadonlyArray<SaidCandidate>, nominated: ReadonlyArray<number> | null, cap = RECENT_SAID_PER_GEN): Array<SaidCandidate & { by: "rules" | "nominated" | "filled" }> {
 const named = new Set<number>();
 for (const index of nominated ?? []) {
  if (Number.isInteger(index) && index >= 0 && index < said.length) named.add(index);
 }
 const rule = rulesIndex(said);
 const chosen = rule < 0 ? [] : [rule];
 const fill = (indexes: Iterable<number>) => {
  for (const index of indexes) {
   if (chosen.length >= cap) break;
   if (!chosen.includes(index)) chosen.push(index);
  }
 };
 if (nominated === null) {
  // Without model nominations keep the user's bookends regardless of language.
  const user = (candidate: SaidCandidate) => candidate.origin === "user";
  const first = said.findIndex(user);
  if (first >= 0) fill([first, said.findLastIndex(user)]);
 } else fill(named);
 if (chosen.length < cap) fill(rankByLiterals(said.map((candidate) => candidate.text)));
 return chosen.sort((a, b) => a - b).map((index) => ({ ...said[index], by: named.has(index) ? "nominated" as const : index === rule ? "rules" as const : "filled" as const }));
}

/**
 * Add a generation to the history: its quotes and its best outcomes, and a line for a file it modified that no
 * outcome names. History only: applyOps never reads it, and a quote grants no authority.
 */
export function appendRecent(
 block: ContinuityBlock, output: ReducerOutput, said: ReadonlyArray<SaidCandidate>, nominated: ReadonlyArray<number> | null = [],
 wrote: readonly string[] = [], fileAction: (path: string, rank: number) => "Edited" | "Wrote" | undefined = () => "Wrote",
): void {
 const recent = (block.recent ??= []);
 const quotes = selectQuotes(said, nominated)
  .map((candidate) => ({ kind: "said" as const, text: storedQuote(candidate.text), gen: block.gen, from: candidate.from, origin: candidate.origin, by: candidate.by, ...(candidate.messageId ? { messageId: candidate.messageId } : {}) }))
  .filter((item) => item.text && !recent.some((kept) => kept.kind === "said" && (kept.origin ?? "peer") === item.origin
   && ((item.messageId !== undefined && kept.messageId === item.messageId) || kept.text === item.text)));
 const keep = new Set(rankByLiterals(output.done.map((item) => item.t)).slice(0, RECENT_DONE_PER_GEN));
 const pending = output.done.some(item => !item.supported) ? openWork(block) : undefined;
 const outcomes = output.done.filter((_item, index) => keep.has(index))
  .map((item): BlockRecentItem => {
   const issueId = !item.supported && pending?.(item.t);
   return { kind: "done", text: boundedOutcome(item.t), gen: block.gen, by: "outcome",
    ...(item.supported ? { supported: true } : {}), ...(issueId ? { issueId } : {}) };
  });
 // The modified files come newest first; the lines are stored oldest first, as everything in a generation is.
 const wrote_ = wrote.slice(0, WROTE_PER_GEN).flatMap((path, rank) => {
  if (output.done.some(item => item.t.includes(path) || item.t.includes(path.slice(path.lastIndexOf("/") + 1)))) return [];
  const verb = fileAction(path, rank);
  return verb ? [{ kind: "done" as const, text: verb + " " + path, gen: block.gen, by: "file" as const }] : [];
 }).reverse();
 recent.push(...quotes, ...outcomes, ...wrote_);
}

/** The count limit applies to open decisions, not to open constraints or issues. */
export function fitBlock(block: ContinuityBlock, pinned?: ReadonlySet<string>): number {
 const expired = block.entries.filter((entry) => entry.closedGen !== undefined && entry.closedGen < block.gen);
 for (const entry of expired) block.entries.splice(block.entries.indexOf(entry), 1);
 if (expired.length) (block.notes ??= []).push("Dropped: " + expired.length + " tombstones older than a generation");
 const decisions = block.entries.filter((entry) => entry.kind === "decision" && entry.status === "open");
 const excess = decisions.length - DECISIONS_KEPT;
 if (excess > 0) {
  const pin = (entry: BlockEntry) => Number(!!pinned?.has(entry.id));
  const rank = (entry: BlockEntry) => decisionPriority(decisionOrigin(entry));
  decisions.sort((a, b) => pin(a) - pin(b) || rank(a) - rank(b) || a.gen - b.gen);
  const dropped = decisions.slice(0, excess);
  for (const entry of dropped) block.entries.splice(block.entries.indexOf(entry), 1);
  const earliest = Math.min(...decisions.slice(excess).map(entry => entry.gen));
  const oldest = dropped.every(entry => entry.gen <= earliest);
  (block.notes ??= []).push("Dropped: " + excess + (oldest ? " oldest" : " lower-priority") + " decisions beyond " + DECISIONS_KEPT);
 }
 ageRecent(block);
 trimRecent(block);
 return Math.max(0, excess);
}

// ── Legacy import (spec 4.5) ────────────────────────────────────────────────

/** Import the structured state of an rc.1 or 10.9.0 entry into a copy of the base block, before any model call. */
export function importLegacyState(base: ContinuityBlock, state: {
 goal: string | null;
 constraints: Array<{ text: string; origin?: "human" }>;
 decisions: Array<{ summary: string; userResponse?: string }>;
 unresolvedErrors: Array<{ message: string; tool: string }>;
 openLoops: Array<{ type: string; status: string; summary: string }>;
}, budgetTokens = Number.POSITIVE_INFINITY): ContinuityBlock {
 const block: ContinuityBlock = { ...base, entries: base.entries.map((entry) => ({ ...entry })) };
 const goal = legacyGoal(state);
 if (goal) block.goal = boundGoal(goal, budgetTokens);
 const openKeys = new Set(block.entries.filter((entry) => entry.status === "open").map((entry) => normalizeFactKey(entry.text)));
 const add = (kind: BlockKind, text: string, origin: BlockOrigin): void => {
  if (historyOnly(kind, { origin, text })) return;
  const key = normalizeFactKey(text);
  if (openKeys.has(key)) return;
  openKeys.add(key);
  block.entries.push({
   id: KIND_LETTER[kind] + block.seq++, kind, text, status: "open", origin, ev: [],
   ...(kind === "decision" ? { legacy: true as const } : {}),
   gen: block.gen, born: block.gen,
  });
 };
 for (const constraint of state.constraints) {
  // Human-origin constraints become user constraints; everything else is model text
  // and never a user quote. Non-live text (status and label lines) is skipped.
  if (isNonLiveConstraintText(constraint.text)) continue;
  add("constraint", constraint.text, constraint.origin === "human" ? "user" : "model");
 }
 for (const error of state.unresolvedErrors) {
  add("issue", clipText(error.tool + ": " + error.message, ENTRY_TEXT_CAP), "observed");
 }
 for (const loop of state.openLoops) {
  // A bugfix loop restates an error that is already imported as an issue.
  if (loop.status === "resolved" || loop.type === "bugfix") continue;
  add("issue", clipText(loop.summary, ENTRY_TEXT_CAP), "model");
 }
 const decisions = state.decisions.filter(item => !HISTORY_SUMMARY_RE.test(item.summary) && !pastDecision(item.summary, item.userResponse));
 let omitted = 0;
 for (const { summary, userResponse } of decisions.slice(-DECISIONS_KEPT)) {
  const text = labelledEvidence(summary, typeof userResponse === "string" ? userResponse : "");
  if (text.length > ENTRY_TEXT_CAP) omitted++;
  else add("decision", text, "model");
 }
 if (omitted) (block.notes ??= []).push("Legacy decisions omitted for length: " + omitted);
 return block;
}
