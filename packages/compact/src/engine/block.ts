/**
 * The continuity block: code-owned state the reducer edits through ops.
 *
 * Every op is accepted or rejected on its own and nothing here throws: a bad
 * op skips that op and is noted and counted, never the whole output. The
 * strict rules are the closed set of spec 3.6 (anti-fabrication, scrub, the
 * token budget); everything else labels or degrades.
 */

import type { BlockEntry, BlockKind, BlockLiteral, BlockOp, BlockOrigin, ContinuityBlock, ReducerOutput } from "../../../shared/src/types.ts";
import { normalizeFactKey } from "../../../shared/src/utils/text.ts";
import { isNonLiveConstraintText } from "../utils/extraction.ts";

export const OPS_CAP = 40;
const DECISIONS_KEPT = 30;
const ENTRY_TEXT_CAP = 300;
const CONSTRAINT_STORE_CAP = 2_000;
const REJECTED_CAP = 200;

/** What the model may cite: m<i> is an index into the window, L<n> a literal of the scan. */
export interface EvidenceContext {
 /** Parallel to the window messages: the branch entry id of each, or null when it is not on the branch. */
 entryIds: readonly (string | null)[];
 /** Whether the message at an index is a user-role, non-injected message. */
 isUser: (index: number) => boolean;
 /** Sender of the agent_mesh message at an index, or null when it is not one. */
 peerSender: (index: number) => null | string;
 /** True for a tool result at an index that carries isError. */
 isErrorResult: (index: number) => boolean;
 literals: ReadonlyMap<string, BlockLiteral>;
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
 reopenOpsRejected: number;
 peerOpsRejected: { originChange: number; authority: number };
}

type CounterKey = keyof Omit<OpCounters, "peerOpsRejected">;

export function emptyCounters(): OpCounters {
 return {
  opsApplied: 0, opsRejected: 0, opsInvalid: 0, opsSkipped: 0, validOpsDiscarded: 0,
  closeOpsRejectedNoEvidence: 0, textOnlyConstraintOpsRejected: 0, supersedeOpsRejected: 0, reopenOpsRejected: 0,
  peerOpsRejected: { originChange: 0, authority: 0 },
 };
}

export function emptyBlock(): ContinuityBlock {
 return { v: 1, gen: 0, seq: 1, goal: null, cover: { from: "", to: "" }, entries: [] };
}

const KIND_LETTER: Record<BlockKind, string> = { constraint: "c", decision: "d", issue: "i" };

export function clipText(text: string, max: number): string {
 return text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text;
}

/** The window index a model-cited m<i> refers to, or null. */
export function messageIndex(ref: string): number | null {
 const match = /^m(\d+)$/.exec(ref);
 return match ? Number(match[1]) : null;
}

/** Branch entry ids for the evidence an op cites; ids off the window are dropped (spec 3.3). */
function resolveEv(op: { ev?: string[] }, ctx: EvidenceContext): string[] {
 const refs = op.ev ?? [];
 const out: string[] = [];
 for (const ref of refs) {
  const index = messageIndex(ref);
  const id = index === null || index >= ctx.entryIds.length ? null : ctx.entryIds[index];
  if (id && !out.includes(id)) out.push(id);
 }
 return out;
}

function evIndexesOf(op: { ev?: string[] }, ctx: EvidenceContext): number[] {
 const refs = op.ev ?? [];
 const out: number[] = [];
 for (const ref of refs) {
  const index = messageIndex(ref);
  if (index !== null && index < ctx.entryIds.length) out.push(index);
 }
 return out;
}

function literalOf(op: BlockOp, ctx: EvidenceContext): BlockLiteral | undefined {
 const ref = "lit" in op ? op.lit : undefined;
 return ref ? ctx.literals.get(ref) : undefined;
}

type Sourced = { text: string; origin: BlockOrigin; from?: string };

/** Stored text: scrubbed, and clipped to the cap its kind allows (a constraint keeps whole, up to 2,000 chars). */
function storedText(text: string, kind: BlockKind | "rejected", scrub: (text: string) => string): string {
 return scrub(clipText(text, kind === "constraint" ? CONSTRAINT_STORE_CAP : kind === "rejected" ? REJECTED_CAP : ENTRY_TEXT_CAP));
}

function entryText(op: BlockOp, ctx: EvidenceContext): Sourced | undefined {
 const literal = literalOf(op, ctx);
 if (literal) return { text: literal.text, origin: literal.origin, from: literal.from };
 const text = "text" in op ? (op.text ?? "").trim() : "";
 return text ? { text: storedText(text, "decision", ctx.scrub), origin: "model" } : undefined;
}

/**
 * Apply the reducer's ops in order. Mutates `block` (a copy of the base) and
 * returns the counters; `block.gen` is the generation being written.
 */
export function applyOps(block: ContinuityBlock, out: ReducerOutput, ctx: EvidenceContext): OpCounters {
 const counters = emptyCounters();
 const ops = Array.isArray(out.ops) ? out.ops : [];
 const byId = new Map(block.entries.map((entry) => [entry.id, entry]));
 const lastIndex = (entry: BlockEntry) => {
  let last = -1;
  for (const id of entry.ev) {
   const index = ctx.entryIds.indexOf(id);
   if (index > last) last = index;
  }
  return last;
 };
 /** True when some cited message has the authority over the entry (H4, H5). */
 const authorityFor = (entry: BlockEntry, indexes: number[]) =>
  indexes.some((index) => {
   if (ctx.isUser(index)) return true;
   const sender = ctx.peerSender(index);
   return entry.origin === "peer" && sender !== null && sender === entry.from;
  });
 /** H4: the evidence must be later in the window than the entry's last evidence. */
 const laterThan = (entry: BlockEntry, indexes: number[]) =>
  indexes.length > 0 && Math.max(...indexes) > lastIndex(entry);
 const bump = (key: CounterKey) => { counters[key]++; };
 const reject = (reason: string) => {
  bump("opsRejected");
  (block.notes ??= []).push("op rejected: " + reason);
 };
 const skip = (reason: string) => {
  bump("opsSkipped");
  (block.notes ??= []).push("op skipped: " + reason);
 };
 const openEntries = (kind: BlockKind) => block.entries.filter((entry) => entry.kind === kind && entry.status === "open");
 const appendEv = (entry: BlockEntry, op: BlockOp) => {
  for (const id of resolveEv(op, ctx)) if (!entry.ev.includes(id)) entry.ev.push(id);
 };

 const add = (op: Extract<BlockOp, { op: "add" }>) => {
  if (op.kind === "constraint" && !literalOf(op, ctx)) {
   // H2: a constraint is a contained quote, never model text.
   bump("textOnlyConstraintOpsRejected");
   return reject("constraint without a contained quote");
  }
  const source = entryText(op, ctx);
  if (!source) return reject("no text");
  const text = storedText(source.text, op.kind, ctx.scrub);
  if (op.kind === "constraint" && openEntries("constraint").some((entry) => normalizeFactKey(entry.text) === normalizeFactKey(text))) return;
  const entry: BlockEntry = {
   id: KIND_LETTER[op.kind] + block.seq++,
   kind: op.kind,
   text,
   status: "open",
   origin: source.origin,
   ev: resolveEv(op, ctx),
   gen: block.gen,
   born: block.gen,
   ...(source.from ? { from: source.from } : {}),
   ...("rejected" in op && op.rejected ? { rejected: storedText(op.rejected, "rejected", ctx.scrub) } : {}),
  };
  block.entries.push(entry);
  byId.set(entry.id, entry);
  bump("opsApplied");
 };

 /** H3, H4, H5 for a close or a supersede; returns the entry or null after rejecting. */
 const authorisedEnd = (op: { id: string; ev: string[] }, verb: "close" | "supersede"): BlockEntry | null => {
  const entry = byId.get(op.id);
  if (!entry) {
   reject("unknown id " + op.id);
   return null;
  }
  if (verb === "close" && entry.status === "closed") return null; // no-op, not a reject
  if (verb === "supersede" && entry.status !== "open") {
   reject("supersede of a " + entry.status + " entry");
   return null;
  }
  const indexes = evIndexesOf(op, ctx);
  if (!resolveEv(op, ctx).length) {
   bump("closeOpsRejectedNoEvidence");
   reject(verb + " without evidence");
   return null;
  }
  if (verb === "supersede" || entry.kind === "constraint" || entry.origin === "peer") {
   if (!(laterThan(entry, indexes) && authorityFor(entry, indexes))) {
    bump("supersedeOpsRejected");
    // H5: evidence from an agent_mesh message acted on an entry it has no authority over.
    if (indexes.some((index) => ctx.peerSender(index) !== null)) counters.peerOpsRejected.authority++;
    reject("evidence without authority over " + entry.id);
    return null;
   }
  }
  return entry;
 };

 const close = (op: Extract<BlockOp, { op: "close" }>) => {
  const entry = authorisedEnd(op, "close");
  if (!entry) return;
  entry.status = "closed";
  entry.closedGen = block.gen;
  appendEv(entry, op);
  entry.gen = block.gen;
  bump("opsApplied");
 };

 const supersede = (op: Extract<BlockOp, { op: "supersede" }>) => {
  const entry = authorisedEnd(op, "supersede");
  if (!entry) return;
  const source = entryText(op, ctx);
  const kind = op.kind ?? entry.kind;
  const next: BlockEntry = {
   id: KIND_LETTER[kind] + block.seq++,
   kind,
   text: storedText(source?.text ?? entry.text, kind, ctx.scrub),
   status: "open",
   origin: source?.origin ?? entry.origin,
   ev: resolveEv(op, ctx),
   gen: block.gen,
   born: block.gen,
   ...(source?.from ? { from: source.from } : {}),
  };
  entry.status = "superseded";
  entry.closedGen = block.gen;
  entry.by = next.id;
  entry.gen = block.gen;
  block.entries.push(next);
  byId.set(next.id, next);
  bump("opsApplied");
 };

 const reopen = (op: Extract<BlockOp, { op: "reopen" }>) => {
  const entry = byId.get(op.id);
  const indexes = evIndexesOf(op, ctx);
  const eligible = entry && entry.status === "closed" && entry.closedGen === block.gen - 1;
  const evidenced = eligible && (entry!.kind === "issue"
   ? indexes.some((index) => ctx.isErrorResult(index))
   : laterThan(entry!, indexes) && authorityFor(entry!, indexes));
  if (!evidenced) {
   bump("reopenOpsRejected");
   return reject("reopen of " + op.id + " without a tombstone of the previous generation or without qualifying evidence");
  }
  entry!.status = "open";
  entry!.closedGen = undefined;
  appendEv(entry!, op);
  entry!.gen = block.gen;
  (block.notes ??= []).push("reopened " + entry!.id);
  bump("opsApplied");
 };

 const update = (op: Extract<BlockOp, { op: "update" }>) => {
  const entry = byId.get(op.id);
  if (!entry) return reject("unknown id " + op.id);
  if (entry.status !== "open") return skip("update on a " + entry.status + " entry " + entry.id);
  const source = entryText(op, ctx);
  // H5: an update never changes the origin of an entry.
  if (source && (source.origin !== entry.origin || (entry.origin === "peer" && source.from !== entry.from))) {
   counters.peerOpsRejected.originChange++;
   counters.opsRejected++;
   (block.notes ??= []).push("op rejected: origin change on " + entry.id);
   return;
  }
  if (source) entry.text = storedText(source.text, entry.kind, ctx.scrub);
  if ("rejected" in op && op.rejected !== undefined) entry.rejected = storedText(op.rejected, "rejected", ctx.scrub);
  appendEv(entry, op);
  entry.gen = block.gen;
  bump("opsApplied");
 };

 for (const op of ops.slice(0, OPS_CAP)) {
  if (op.op === "add") add(op);
  else if (op.op === "close") close(op);
  else if (op.op === "reopen") reopen(op);
  else if (op.op === "update") update(op);
  else if (op.op === "supersede") supersede(op);
  else {
   bump("opsInvalid");
   (block.notes ??= []).push("invalid op " + String((op as { op?: unknown }).op));
  }
 }
 counters.validOpsDiscarded += Math.max(0, ops.length - OPS_CAP);
 if (ops.length > OPS_CAP) (block.notes ??= []).push("ops over cap: " + (ops.length - OPS_CAP) + " valid ops not applied");
 return counters;
}

/**
 * Storage bound before render (spec 3.3, 3.5). Nothing open is ever deleted,
 * refused or clipped by count: the newest user instruction always stays.
 */
export function fitBlock(block: ContinuityBlock): void {
 const expired = block.entries.filter((entry) => entry.closedGen !== undefined && entry.closedGen < block.gen);
 for (const entry of expired) block.entries.splice(block.entries.indexOf(entry), 1);
 if (expired.length) (block.notes ??= []).push("Dropped: " + expired.length + " tombstones older than a generation");
 const decisions = block.entries.filter((entry) => entry.kind === "decision" && entry.status === "open");
 const excess = decisions.length - DECISIONS_KEPT;
 if (excess > 0) {
  for (const entry of decisions.slice(0, excess)) block.entries.splice(block.entries.indexOf(entry), 1);
  (block.notes ??= []).push("Dropped: " + excess + " oldest decisions beyond " + DECISIONS_KEPT);
 }
}

// ── Legacy import (spec 4.5) ────────────────────────────────────────────────
// legacy-import: remove in 11.1.0

/** Import the structured state of an rc.1 or 10.9.0 entry into a copy of the base block, before any model call. */
export function importLegacyState(base: ContinuityBlock, state: {
 goal: string | null;
 constraints: Array<{ text: string; origin?: "human" }>;
 decisions: Array<{ summary: string }>;
 unresolvedErrors: Array<{ message: string; tool: string }>;
 openLoops: Array<{ type: string; status: string; summary: string }>;
}): ContinuityBlock {
 const block: ContinuityBlock = { ...base, entries: base.entries.map((entry) => ({ ...entry })) };
 if (state.goal) block.goal = state.goal;
 const openKeys = new Set(block.entries.filter((entry) => entry.status === "open").map((entry) => normalizeFactKey(entry.text)));
 const add = (kind: BlockKind, text: string, origin: BlockOrigin): void => {
  const key = normalizeFactKey(text);
  if (openKeys.has(key)) return;
  openKeys.add(key);
  block.entries.push({
   id: KIND_LETTER[kind] + block.seq++, kind, text, status: "open", origin, ev: [],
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
 for (const decision of state.decisions.slice(-DECISIONS_KEPT)) {
  add("decision", clipText(decision.summary, ENTRY_TEXT_CAP), "model");
 }
 return block;
}
