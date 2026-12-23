import type { BlockEntry } from "../../../shared/src/types.ts";
import type { EvidenceContext } from "./block.ts";
import { directiveKey } from "../domain/summary-parse.ts";
import type { BlockLiteral, BlockOp, ReducerOutput, UserEvidence } from "./types.ts";

const protectedEntry = (entry: BlockEntry) => entry.origin === "user" && entry.kind !== "issue";

function wholeSource(proof: UserEvidence | undefined, literals: EvidenceContext["literals"]): BlockLiteral | undefined {
 const source = typeof proof?.lit === "string" ? literals.get(proof.lit) : undefined;
 if (source?.origin === "user" && source.role === "constraint" && !source.parent && !source.partial) return source;
}

function subjectOf(proof?: UserEvidence) {
 const target = typeof proof?.target === "string" ? proof.target.trim().toLowerCase() : "";
 return /[\p{L}\p{N}]/u.test(target) ? target : "";
}

// A shared substring of two identifiers (e.g. db and db2) is not a reference.
export function phraseIndex(words: string, phrase: string) {
 if (!phrase) return -1;
 const inside = /[\p{L}\p{M}\p{N}_/\\+@-]/u;
 for (let at = words.indexOf(phrase); at >= 0; at = words.indexOf(phrase, at + 1)) {
  const end = at + phrase.length;
  if (inside.test(words[at - 1] ?? "") || inside.test(words[end] ?? "")) continue;
  if (words[at - 1] === "." || (words[end] === "." && inside.test(words[end + 1] ?? ""))) continue;
  return at;
 }
 return -1;
}

function mentions(text: string, phrase: string) {
 return phraseIndex(text.replace(/\[REDACTED:[^\]]*\]/g, "\0").toLowerCase(), phrase) >= 0;
}

// A question or explicit contradiction vetoes a model's verdict, never proves one.
const uncertain = /[?？؟]|\b(?:no|not|never|pending|failed|failing|unconfirmed|unknown|unresolved)\b|n['’]t\b|(?:^|\s)(?:hayır|değil|bekliyor|geçmedi|başarısız)(?=\s|[.!,:;]|$)/iu;

const completed = /^(?:(?:is|was|has been|has|are|were|have|have been) )?(?:passed|fixed|resolved|confirmed|approved|available|ready|done|completed|succeeded|verified|works|geçti|düzeldi|tamamlandı|çözüldü|onaylandı)(?: now| again)?[.!]?$/iu;
const sentenceBreak = /(?<=[.!?。！？])\s+/u;
const clauseBreak = /[,;，；]\s*|(?<=[.!?。！？])\s+|\s+and\s+(?=keep\s)|\s+ve\s+(?=.+ kalsın[.!]?$)/iu;
const qualified = /(?:^|\s)(?:only|unless|except|but|provided|if|until|before|after|once|when|ancak|ama|sadece|yalnızca|eğer|önce|sonra|şartıyla)(?=$|\s|[,:;.!?])/iu;

export interface Change {
 intent: "withdraw" | "reinstate" | "replace";
 subject: string;
 scope?: string;
 keep?: string;
}

// Keep whitespace significant inside identifiers; a quoted filename is one subject.
function objectOf(text: string) {
 return text.trim().toLowerCase().replace(/[.!。！]$/u, "").replace(/^the /, "")
  .replace(/ (?:decision|rule|mode|request|kuralını|kararını)$/u, "")
  .replace(/^(["'`])(.+)\1$/u, "$2");
}

// Only the old side identifies what is being replaced. The entire turn becomes the new entry.
function replacement(text: string, clause: string, previous?: BlockEntry): Change | undefined {
 const change = clause.trim().replace(/^please\s+/i, "");
 const replace = /^(?:for (.+?) )?replace (.+?) (?:with|by) \S/iu.exec(change);
 const object = replace?.[2]
  ?? /^replace (.+?):\s+\S/iu.exec(change)?.[1]
  ?? /^(?:switch from|change) (.+?) to \S/iu.exec(change)?.[1]
  ?? /^use .+? instead of (.+)/iu.exec(change)?.[1]
  ?? /^(.+?) yerine .+? (?:kullan|kullanalım|geç|geçelim)[.!]?$/iu.exec(change)?.[1]
  ?? /^(.+?)['’]?(?:dan|den|tan|ten) .+? (?:geç|geçelim)[.!]?$/iu.exec(change)?.[1];
 const prior = previous && directiveKey(previous.text);
 if (object) {
  const [old, context] = object.split(/ for /iu, 2);
  const subject = objectOf(old);
  const scope = replace?.[1] ?? context ?? / (?:with|by|to) .+? for (.+)$/iu.exec(change)?.[1];
  const revised: Change = { intent: "replace", subject, scope: scope && objectOf(scope) };
  if (text === clause) return revised;
  const rest = text.slice(clause.length).replace(/^[,;，；]?\s*/u, "");
  const limit = /(?:^|\bonly )(?:for|in) (.+)$/iu.exec(rest);
  if (/\b(?:keep|but|except)\b/iu.test(rest)) return;
  // A bare “Use X” has no old condition to reconcile. The new turn is retained in full.
  if (!scope && prior === "use " + subject && /^only /iu.test(rest)) return revised;
  if (qualified.test(rest.slice(0, limit?.index))) return;
  if (!limit) return revised;
  const qualifier = objectOf(limit[1]);
  if (!qualifier || (scope && revised.scope !== qualifier)) return;
  return { ...revised, scope: qualifier };
 }
 if (/^always /i.test(change) && (!previous || prior === directiveKey(change).replace(/^always /, "never "))) {
  return { intent: "replace", subject: objectOf(change.slice(7)) };
 }
 const revised = /^use the new (.+)/iu.exec(change);
 if (revised && (!previous || prior === directiveKey(change).replace(/^use the new /, "use the old "))) {
  return { intent: "replace", subject: objectOf(revised[1]) };
 }
 const instead = /^ask .+ before .+ to (.+) instead[.!]?$/iu.exec(change);
 if (instead) return { intent: "replace", subject: objectOf(instead[1]) };
 const approval = /^onay şartını kaldırıyorum,\s+(\S+) /iu.exec(text);
 if (approval && (!prior || /(?:^|\s)onay/iu.test(prior))) return { intent: "replace", subject: objectOf(approval[1]) };
}

// Parse the action, not a verb in a quotation or an incidental mention in its clause.
export function explicitChange(text: string, previous?: BlockEntry): Change | undefined {
 if (uncertain.test(text)) return;
 const [first, tail, more] = text.split(clauseBreak, 3);
 const revised = replacement(text, first, previous);
 if (revised) return revised;
 if (more !== undefined || qualified.test(text)) return;
 let keep: string | undefined;
 if (tail !== undefined) {
  const retained = /^(?:(?:and )?keep (?:using )?(.+)|(.+) kalsın)$/iu.exec(tail.trim().replace(/[.!。！]$/u, ""));
  if (!retained) return;
  keep = objectOf(retained[1] ?? retained[2]);
 }
 const clause = first.trim().replace(/[.!。！]$/u, "");
 const active = /^(?:(?:i|we|please) )?(withdraw|revoke|rescind|lift|remove|cancel|reinstate|restore|reopen) (.+)$/iu.exec(clause);
 const passive = /^(.+?) (?:is|was|has been) (withdrawn|revoked|rescinded|lifted|removed|cancelled|canceled|reinstated|restored|reopened)(?:: .+)?$/iu.exec(clause);
 const tr = /^(.+?) (geri çekiyorum|kaldır(?:ıyorum)?|iptal ediyorum|geri getir|yeniden uygula)$/iu.exec(clause);
 const verb = active?.[1] ?? passive?.[2] ?? tr?.[2];
 if (!verb) return;
 const intent = /^(?:reinstate|restore|reopen|geri getir|yeniden uygula)/iu.test(verb) ? "reinstate" : "withdraw";
 const object = (active?.[2] ?? passive?.[1] ?? tr![1]).replace(/^the /i, "");
 const scoped = /^(.+?) (?:rule|decision) (?:for|on) (.+)$/iu.exec(object);
 const subject = objectOf(scoped?.[1] ?? object.replace(/^(?:(?:rule|request|decision) (?:for|on|to (?:keep )?)|ban on .+? to )/iu, ""));
 return { intent, subject, scope: scoped ? objectOf(scoped[2]) : undefined, keep };
}

export function needsWholeTurn(text: string) {
 return qualified.test(text) || /(?:^|\s)(?:approval|onay)(?=$|\s|[,:;.!?])/iu.test(text);
}

function exactQuotes(text: string, target: string, scope?: string) {
 return text.replace(/"[^"\n]+"|'[^'\n]+'|`[^`\n]+`/g, quoted => {
  const value = quoted.slice(1, -1).toLowerCase();
  return value === target || value === scope ? quoted : "\0";
 });
}

// Show a possible match for context, but only a complete scope match can authorize the change.
export function changeMatch(text: string, { subject, scope }: Change) {
 if (!subject || !(mentions(text, subject) || (/^[\p{L}]+(?: [\p{L}]+)+$/u.test(subject) && mentions(text, subject + "s")))) return 0;
 if (!scope) return 2;
 const positive = text.split(/\b(?:never|except|excluding|not|without)\b/iu, 1)[0];
 return mentions(exactQuotes(positive, scope), scope) ? 2 : 1;
}

function matchesChange(change: Change, entry: BlockEntry, target: string, open: BlockEntry[], ctx: EvidenceContext, sourceId: string) {
 const { subject, scope, keep } = change;
 if (!subject || !target || /\s{2,}|[\r\n\t]/u.test(target)) return false;
 const text = exactQuotes(entry.text, target, scope);
 if (!mentions(text, target) || (!mentions(subject, target) && !(scope && mentions(scope, target)))) return false;
 const match = changeMatch(text, change);
 if (!match || (match === 1 && !(scope?.includes("[redacted:") && ctx.sameRedactedScope?.(entry, sourceId)))) return false;
 if (keep && (mentions(entry.text, keep) ||
   !open.some(other => ctx.targets.get(other.id) === other.text && mentions(other.text, keep)))) return false;
 return !open.some(other => other !== entry && mentions(other.text, target));
}

export function withdrawsPeerRequest(entry: BlockEntry, op: BlockOp, at: number, ctx: EvidenceContext) {
 const source = wholeSource(op, ctx.literals);
 if (op.intent !== "withdraw" || !source || source.entryId !== ctx.entryIds[at] || !ctx.isUser(at, source.text)) return false;
 const change = explicitChange(source.text, entry);
 return change?.intent === "withdraw" && matchesChange(change, entry, subjectOf(op), [], ctx, source.entryId);
}

function taskScope(text: string) {
 return text.toLowerCase().replace(/\blocally\b/g, "local").match(/\b(?:production|prod|staging|development|dev|preview|local|qa)\b/g)?.join();
}

export function confirmsTask(
 user: string, id: string | null, claim: string, proof: UserEvidence | undefined, literals: ReadonlyMap<string, BlockLiteral>,
) {
 if (!id || proof?.intent !== "confirm") return false;
 const source = wholeSource(proof, literals);
 const target = subjectOf(proof);
 if (source?.entryId !== id || source.text !== user || !target || !mentions(claim, target)
  || uncertain.test(user) || qualified.test(user)) return false;
 return user.split(sentenceBreak).some(sentence => {
  const parts = sentence.split(/[,;，；]|\s+(?:while|and|whereas|although|ve|oysa)\s+/iu);
  return parts.some((part, i) => {
   const at = phraseIndex(part.toLowerCase(), target);
   if (at < 0 || part.includes("[REDACTED:")) return false;
   if (taskScope(part) !== taskScope(claim)) return false;
   const head = part.slice(0, at).trimStart();
   const tail = part.slice(at + target.length).trim();
   // In “the report for X passed”, X is not the subject of the result.
   if (/\b(?:for|of|about|during|on|with|in)\b/iu.test(head)) return false;
   if (completed.test(tail)) return true;
   if (i === 0 && parts.length === 2 && /^(?:(?:i|we) )?reran (?:the )?$/i.test(head)) {
    return (!tail || /^with /i.test(tail)) && /^\s*all (?:\d+ )?passed[.!]?$/i.test(parts[1]);
   }
   return /^[.!]?$/.test(tail) && /^(?:i|we) (?:verified|confirmed|fixed|approved|completed|resolved) (?:the )?$/i.test(head);
  });
 });
}

/** Resolve against the request snapshot, not IDs or text created by earlier ops in the reply. */
export function resolveUserChanges(actions: BlockOp[], entries: ReadonlyMap<string, BlockEntry>, ctx: EvidenceContext) {
 const rejected = new Set<BlockOp>();
 const additions = new Map<string, BlockOp[]>();
 const changes = new Map<string, { op: BlockOp; at: number; intent: Change["intent"] }[]>();
 const open = [...entries.values()].filter(entry => protectedEntry(entry) && entry.status === "open");
 for (const op of actions) {
  if (op?.op !== "add" || op.kind === "issue" || typeof op.lit !== "string") continue;
  const source = ctx.literals.get(op.lit.split(".", 1)[0]);
  if (source?.origin !== "user") continue;
  additions.set(source.entryId, [...(additions.get(source.entryId) ?? []), op]);
  if (!ctx.literals.has(op.lit)) rejected.add(op);
 }

 for (const op of actions) {
  if (!op || typeof op !== "object" || !("id" in op)) continue;
  const entry = entries.get(op.id);
  if (!entry || !protectedEntry(entry)) continue;
  if (op.op === "update" && entry.status !== "open") {
   rejected.add(op);
   continue;
  }
  const literal = wholeSource(op, ctx.literals);
  // Leave origin changes to the applier's dedicated counter.
  if (op.op === "update" && op.lit && ctx.literals.get(op.lit)?.origin === "peer") continue;
  if (op.op === "close" || op.op === "supersede") {
   for (const ref of Array.isArray(op.ev) ? op.ev : []) {
    if (typeof ref !== "string" || !/^m\d+$/.test(ref)) continue;
    const id = ctx.entryIds[Number(ref.slice(1))];
    const split = id && additions.get(id);
    if (!split) continue;
    for (const add of split) rejected.add(add);
    rejected.add(op);
   }
  }
  if (rejected.has(op)) continue;
  if (!literal) {
   rejected.add(op);
   continue;
  }
  const at = ctx.entryIds.indexOf(literal.entryId);
  if (at < 0 || !ctx.isUser(at, literal.text)) {
   rejected.add(op);
   continue;
  }
  if (op.op === "update") {
   // Reaffirmation can restore a source but must not overwrite the previous choice in place.
   if (entry.text !== literal.text || (entry.sourceMismatch && op.rejected !== undefined)) rejected.add(op);
   continue;
  }
  const intent = op.op === "close" ? "withdraw" : op.op === "reopen" ? "reinstate" : "replace";
  const subject = subjectOf(op);
  const cited = Array.isArray(op.ev) && op.ev.length === 1 && op.ev[0] === "m" + at;
  const visible = ctx.targets.get(entry.id) === entry.text && ctx.scrub(entry.text) === entry.text;
  const change = explicitChange(literal.text, entry);
  if (!visible || !cited || op.intent !== intent || entry.text === literal.text
    || (op.op === "supersede" && op.kind !== undefined && op.kind !== entry.kind)
    || !change || !matchesChange(change, entry, subject, open, ctx, literal.entryId)) {
   rejected.add(op);
   continue;
  }
  changes.set(entry.id, [...(changes.get(entry.id) ?? []), { op, at, intent: change.intent }]);
 }
 for (const group of changes.values()) {
  const latest = Math.max(...group.map(change => change.at));
  const tied = group.filter(change => change.at === latest).length > 1;
  for (const { op, at, intent } of group) {
   if (tied || at < latest || op.intent !== intent) rejected.add(op);
  }
 }
 return rejected;
}

/** A rejected directive cannot become active by being repeated outside ops. History remains verbatim. */
export function groundedNarrative(out: ReducerOutput, refused: ReadonlySet<BlockOp>, literals: EvidenceContext["literals"], active: (text: string) => boolean) {
 const blocked = new Set<string>();
 const fragments = new Set<string>();
 for (const literal of literals.values()) if (literal.partial) fragments.add(directiveKey(literal.text));
 for (const op of refused) {
  if (typeof op.lit !== "string") continue;
  const literal = literals.get(op.lit) ?? literals.get(op.lit.split(".", 1)[0]);
  if (literal?.origin === "user") blocked.add(directiveKey(literal.text));
 }
 const allowed = (text: string) => {
  if (!active(text)) return false;
  if (!blocked.size && !fragments.size) return true;
  const key = directiveKey(text);
  if (!key) return true;
  for (const source of blocked) if (source.startsWith(key)) return false;
  return !fragments.has(key);
 };
 const goal = out.goal;
 const direction = goal && ("lit" in goal ? literals.get(goal.lit)?.text : goal.text);
 return {
  ...out, goal: direction && !allowed(direction) ? undefined : goal,
  next: out.next.filter(allowed),
  inFlight: out.inFlight.filter(item => allowed(item.t)),
  done: out.done.filter(item => allowed(item.t)),
 };
}
