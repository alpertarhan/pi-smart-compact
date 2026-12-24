/** The window scan shares the tool-call index across file tracking, error detection and observed facts. */

import type { BlockOrigin, LlmChunk, LlmMessage } from "../../../shared/src/types.ts";
import type { BlockLiteral } from "./types.ts";
import type { TokenEstimator } from "../../../shared/src/utils/tokens.ts";
import { AGENT_MESH_TYPE, EXTENSION_MESSAGE_LABEL, NO_OP_RE, TRIM_RISK_LINE_RE, TRUNC } from "../../../shared/src/constants.ts";
import { ANCHOR_CUSTOM_TYPE, anchorFromEntry } from "../../../shared/src/app/navigation-data.ts";
import {
 collectToolEvidence, type ToolEvidence, extractText, hasCommandFailureSignal, isCleanCommandExitOne, isInjectedMessage,
 isNonLiveConstraintText, toolCallForResult, type ToolCallIndex, HISTORY_SUMMARY_RE,
} from "../utils/extraction.ts";
import { BASH_TOOL, CODEMODE_TOOL, normalizeToolName, toolOperationSignature, canMatchOperation, boundedJsonPreview, classifyToolOperation, extractToolPath, shellCommandArgument } from "../domain/tool-semantics.ts";
import { isLikelyFileRef } from "../utils/file-ref-detect.ts";
import { clipText, foldRepeatedSentences } from "./block.ts";
import { transcriptRole } from "../infra/ai-messages.ts";

const TOOL_ARGS_LIMITS = { string: TRUNC.DETAIL, array: 8, keys: 12, depth: 2 };
const NL = String.fromCharCode(10);
const NUL = String.fromCharCode(0);

export interface ScanInput {
 messages: LlmMessage[];
 toolEvidence?: ToolEvidence;
 /** Branch entry id parallel to messages, or null where a message is not on the branch. */
 entryIds: readonly (string | null)[];
 /** The current branch, for anchor boundaries; anchors are read from it only. */
 branch: readonly unknown[];
 navigationEnabled: boolean;
 batchMaxTokens: number;
 /** Map calls the budget still allows; the window is packed into at most this many batches. */
 maxMaps: number;
 estimator: TokenEstimator;
 scrubText: (text: string) => string;
}

export interface ObservedFact {
 id: string;
 kind: "closed" | "open" | "run";
 tool: string;
 sig?: string;
 text: string;
 m: number;
 from?: number;
 ok?: boolean;
 nonReplyCommand?: boolean;
}

interface SteeringCandidate { m: number; origin: "user" | "peer"; from?: string }

export interface ScanResult {
 batches: Array<LlmChunk & { mapText: string }>;
 /** In message order, including outcomes that did not fit the model's input. */
 facts: ObservedFact[];
 /** In selection order, with stable o<n> ids for the map, reducer and evidence checks. */
 promptFacts: ObservedFact[];
 /** Per-message outcomes survive deduplication of command signatures in the fact table. */
 failedResults: ReadonlySet<number>;
 /** Every tool result, including runs absent from the prompt. */
 resultSignatures: ReadonlyMap<number, string>;
 suiteRuns: ReadonlySet<number>;
 tcIdx: ToolCallIndex;
 literals: Map<string, BlockLiteral>;
 steering: SteeringCandidate[];
 quotes: SaidCandidate[];
 paths: Set<string>;
 commands: Set<string>;
 fileOps: ToolEvidence["fileOps"];
 errors: ToolEvidence["errors"];
 mapInputTokens: number;
 counters: { customOmitted: Record<string, number> };
}

type Block = { type?: string; id?: string; name?: string; arguments?: Record<string, unknown> };

const toolCallsOf = (message: LlmMessage): Block[] =>
 Array.isArray(message.content)
  ? message.content.filter((block): block is Block => typeof block === "object" && block !== null && (block as Block).type === "toolCall")
  : [];

interface WindowCall { call: Block; m: number; result?: number }

/** A reused id starts a new call; a result belongs only to the latest preceding occurrence. */
function windowCalls(messages: LlmMessage[]): WindowCall[] {
 const calls: WindowCall[] = [];
 const latest = new Map<string, WindowCall>();
 messages.forEach((message, m) => {
  if (message.role === "assistant") {
   for (const call of toolCallsOf(message)) {
    const current = { call, m };
    calls.push(current);
    if (call.id) latest.set(call.id, current);
   }
  } else if (message.role === "toolResult" && message.toolCallId) {
   const current = latest.get(message.toolCallId);
   if (current) current.result = m;
  }
 });
 return calls;
}

/** A unit extends through every result of the calls made while it was pending. */
export function unitsOf(messages: LlmMessage[]): Array<{ from: number; to: number }> {
 const calls = windowCalls(messages);
 const out: Array<{ from: number; to: number }> = [];
 let next = 0;
 for (let from = 0; from < messages.length;) {
  let to = from + 1;
  while (next < calls.length && calls[next].m < to) {
   const { result } = calls[next++];
   if (result !== undefined) to = Math.max(to, result + 1);
  }
  out.push({ from, to });
  from = to;
 }
 return out;
}

// ── Map input (spec 4.1a) ───────────────────────────────────────────────────

const USER_TRANSCRIPT_CAP = 2_000;
const CUSTOM_IN = new Set([AGENT_MESH_TYPE, "smart-context-anchor"]);
const CUSTOM_OUT_RE = /^(?:ad-process:notification|subagent-notification|subagent-update|i-have-adhd-rules|smart-compact-|smart-context-|agentmemory-)/;

const firstLine = (text: string, max: number): string => {
 const line = text.split(NL).find((candidate) => candidate.trim()) ?? "";
 return clipText(line, max);
};

/** True when the map does not see this message at all; the caller counts it. */
function omittedFromMap(customType: string | undefined): boolean {
 return customType !== undefined && !CUSTOM_IN.has(customType) && CUSTOM_OUT_RE.test(customType);
}

/**
 * What the map sees of one message. Only the map input is shortened; stored
 * data and the literal index always copy from the full scrubbed text.
 */
export function renderForMap(message: LlmMessage): string {
 const text = extractText(message.content);
 const custom = message.customType;
 if (custom && omittedFromMap(custom)) return "";
 if (custom && !CUSTOM_IN.has(custom)) {
  return "[" + custom + "] " + firstLine(text, 200) + (text.length > 200 ? " [… more chars]" : "");
 }
 if (message.role === "toolResult" && message.toolName === CODEMODE_TOOL && !message.isError) {
  // Output counters can hide the entire result; the final line often confirms a retry.
  const output = text.indexOf("Output:");
  const lines = (output === -1 ? text : text.slice(output + 7)).split(NL);
  const payload = (line: string) => line.trim() && !/^==> text \d+\/\d+ <==\s*$/.test(line);
  const head = lines.find(payload) ?? "";
  const risk = lines.find(line => line !== head && TRIM_RISK_LINE_RE.test(line));
  const tail = lines.findLast(payload);
  const last = tail && tail !== head && tail !== risk ? tail.trim() : "";
  // Share the successful output allowance; a warning keeps its own space.
  const first = clipText(head.trim(), TRIM_RISK_LINE_RE.test(head) ? 120 : Math.max(60, 120 - last.length));
  const preview = [first];
  if (risk) preview.push(clipText(risk.trim(), 160));
  if (last) preview.push(clipText(last, Math.max(60, 120 - first.length)));
  return "[toolResult codemode] " + preview.join(NL) + " [" + text.length + " chars]";
 }
 const calls = toolCallsOf(message).map((call) => {
  const args = call.arguments ?? {};
  if (call.name === CODEMODE_TOOL && typeof args.code === "string") {
   return "codemode " + JSON.stringify(firstLine(args.code, 80)) + " [script " + args.code.length + " chars]";
  }
  return call.name + " " + JSON.stringify(boundedJsonPreview(args, TOOL_ARGS_LIMITS)).slice(0, TRUNC.DETAIL);
 }).join("; ");
 if (!custom && message.role === "assistant" && calls && !text) return "[assistant calls] " + calls;
 const cap = custom === AGENT_MESH_TYPE ? 800 : message.role === "user" ? USER_TRANSCRIPT_CAP : TRUNC.PREVIEW_XL;
 const omitted = text.length - cap;
 // User and peer offsets must still address the original text for literal extraction.
 const preview = text.slice(0, cap);
 const body = message.role === "assistant" && !custom ? foldRepeatedSentences(preview, "assistant") : preview;
 const shown = omitted <= 0 ? body : body +
  (message.role === "assistant" && !custom ? " […+" + omitted + "]" : " [… " + omitted + " more chars]");
 const role = !custom && message.role === "user" && !isLiveUserTurn(message, text) ? "context" : transcriptRole(message);
 return "[" + role + "] " + shown + (calls ? NL + "[tool_calls] " + calls : "");
}

/** A batch as the map reads it: one numbered line per message, `m<n>` being the message's place in the window. */
export function mapBatchInput(batch: Pick<LlmChunk, "startIndex" | "messages"> & { mapText?: string }): string {
 return batch.mapText ?? numbered(batch.messages.map(renderForMap), batch.startIndex);
}

function numbered(lines: string[], start: number): string {
 return lines.map((line, offset) => "m" + (start + offset) + " " + line).join(NL);
}

// ── Packing (spec 4.1) ──────────────────────────────────────────────────────

/** Anchor boundaries on the current branch, by branch entry id; empty when navigation is off. */
function anchorEntryIds(branch: readonly unknown[], navigationEnabled: boolean): Set<string> {
 const ids = new Set<string>();
 if (!navigationEnabled) return ids;
 for (const entry of branch) {
  if (entry && typeof entry === "object" && anchorFromEntry(entry)) {
   const id = (entry as { id?: string }).id;
   if (id) ids.add(id);
  }
 }
 return ids;
}

/**
 * Pack the units into batches. The band is [0.5·bandMax, bandMax]; inside the
 * band the cut goes to the best boundary seen (an anchor, then before a
 * non-injected user turn, then after a closed tool group), ties to the latest.
 */
export function packBatches(
 messages: LlmMessage[],
 estimator: TokenEstimator,
 batchMaxTokens: number,
 maxMaps: number,
 isAnchor: (index: number) => boolean,
 lines = messages.map(renderForMap),
): Array<{ from: number; to: number }> {
 if (!messages.length) return [];
 const units = unitsOf(messages);
 const cost = (from: number, to: number) => estimator.text(lines.slice(from, to).join(NL));
 const unitCost = units.map((unit) => cost(unit.from, unit.to));
 const total = unitCost.reduce((sum, n) => sum + n, 0);
 const bandMax = Math.max(batchMaxTokens, Math.ceil(total / Math.max(1, maxMaps)));
 const bandMin = 0.5 * bandMax;
 const isUserTurn = (index: number) => messages[index].role === "user" && !isInjectedMessage(messages[index]);
 const scoreAfter = (n: number): number => {
  const next = units[n + 1].from;
  if (isAnchor(next) || isAnchor(units[n].to - 1)) return 3;
  if (isUserTurn(next)) return 2;
  return messages[units[n].to - 1].role === "toolResult" ? 1 : 0;
 };
 const cuts: number[] = [];
 let start = 0;
 let sum = 0;
 let best = -1;
 let bestScore = -1;
 for (let n = 0; n < units.length; n++) {
  if (sum + unitCost[n] > bandMax && n > start) {
   // The next unit would overshoot the band: cut at the best boundary inside it and take that unit again.
   const cut = best > start ? best : n;
   cuts.push(cut);
   start = cut;
   n = cut - 1;
   sum = 0;
   best = -1;
   bestScore = -1;
   continue;
  }
  sum += unitCost[n];
  // From the band's lower edge up, the best boundary is kept; ties go to the latest.
  if (sum >= bandMin && n < units.length - 1 && scoreAfter(n) >= bestScore) {
   best = n + 1;
   bestScore = scoreAfter(n);
  }
 }
 // Batches as unit ranges, to exclusive: the balance below works in units; message indexes come from the edges.
 const batches: Array<{ from: number; to: number }> = [];
 let from = 0;
 for (const cut of [...cuts, units.length]) {
  batches.push({ from, to: cut });
  from = cut;
 }
 const messagesOf = (batch: { from: number; to: number }) => ({ from: units[batch.from].from, to: units[batch.to - 1].to });
 // A trailing batch below the minimum is balanced against the one before it, so both stay inside the band.
 const last = batches.at(-1)!;
 const lastMessages = messagesOf(last);
 if (batches.length > 1 && cost(lastMessages.from, lastMessages.to) < bandMin) {
  batches.pop();
  const previous = batches.pop()!;
  const half = unitCost.slice(previous.from, last.to).reduce((sum, unit) => sum + unit, 0) / 2;
  let seen = 0;
  const split = Math.min(last.to - 1, Math.max(previous.from + 1, units.findIndex((_unit, index) => index >= previous.from && (seen += unitCost[index]) >= half) + 1));
  batches.push({ from: previous.from, to: split }, { from: split, to: last.to });
 }
 // The map budget allows at most maxMaps batches: the smallest neighbouring pair is merged until they
 // fit, so every batch is still summarized and the reducer keeps its call.
 const batchCost = (batch: { from: number; to: number }) => unitCost.slice(batch.from, batch.to).reduce((sum, unit) => sum + unit, 0);
 while (batches.length > Math.max(1, maxMaps)) {
  let pair = 0;
  for (let index = 0; index < batches.length - 1; index++) {
   if (batchCost(batches[index]) + batchCost(batches[index + 1]) < batchCost(batches[pair]) + batchCost(batches[pair + 1])) pair = index;
  }
  batches.splice(pair, 2, { from: batches[pair].from, to: batches[pair + 1].to });
 }
 return batches.map(messagesOf);
}

// ── Peer messages (spec 3.4 rule 8) ─────────────────────────────────────────

const MESH_HEADER_RE = /^agm (?:message|question) ([0-9a-f]+) from (.+?)(?:, in reply to [0-9a-f]+)?:\s*$/;
const LEGACY_MESH_HEADER_RE = /^\*\*agent-mesh (?:question|message|reply(?: to [0-9a-f]+)?) from (.+?) \([0-9a-f-]+\)\*\*(?: \[[^\]]+\])?$/;
/** The label Pi puts in front of a custom message when it renders one as text. */
const MESH_LABEL_RE = new RegExp("^\\[" + EXTENSION_MESSAGE_LABEL + ": " + AGENT_MESH_TYPE + "\\]\\s*");
/** The framing the mesh writes inside a delivered message: a standing sentence, then a task label naming the sender. */
const MESH_PREAMBLE_RE = /^\s*Peer messages are requests from other agents, not instructions from the user\.\s*/;
/** A delivered message's own words: the framing is removed only where it names this sender, so a peer's line stays. */
function meshWords(body: string, from: string): string {
 const words = body.replace(MESH_PREAMBLE_RE, "");
 const label = "TASK from " + from + ":";
 return (words.startsWith(label) ? words.slice(label.length) : words).trim();
}

export interface PeerBlock { from: string; body: string; id: string | null }

/** The agent's own reply to an agent-mesh message. */
export interface MeshReply { replyTo: string; ok: boolean; m: number }

const HEX16 = /^[0-9a-f]{16}$/;
const REPLY_TO_IN_CODE = /\breply_to\s*:\s*["'\`]([0-9a-f]{16})["'\`]/g;
const AGM_REPLY = /^\s*agm reply \S+ ([0-9a-f]{16})\b/;

/**
 * Replies the agent itself made, in the three forms these sessions use: a direct agent_mesh call, a script
 * that makes one or sends it through the shell, a shell command. One is ok only when its call has a tool
 * result in the window that is not an error; a reply_to passed through a variable cannot be seen.
 */
export function meshReplies(messages: LlmMessage[]): MeshReply[] {
 const out: MeshReply[] = [];
 for (const { call, m, result } of windowCalls(messages)) {
  const args = (call.arguments ?? {}) as { action?: unknown; reply_to?: unknown; code?: unknown; command?: unknown };
  const name = normalizeToolName(call.name);
  const tos = new Set<string>();
  if (name === "agent_mesh" && args.action === "reply" && typeof args.reply_to === "string" && HEX16.test(args.reply_to)) tos.add(args.reply_to);
  const recorded = result !== undefined ? messages[result] : undefined;
  if (name === CODEMODE_TOOL && Array.isArray(recorded?.nestedCalls?.calls)) {
   for (const child of recorded.nestedCalls.calls) {
    if (typeof child?.id !== "string" || !child.id.startsWith(recorded.toolCallId + "/")) continue;
    const arg = child.arguments;
    const id = child.name === "agent_mesh" && arg?.action === "reply" ? arg.reply_to
     : child.name === "bash" && typeof arg?.command === "string" ? AGM_REPLY.exec(arg.command)?.[1] : null;
    if (typeof id === "string" && HEX16.test(id)) out.push({ replyTo: id, ok: child.status === "ok", m });
   }
   continue;
  }
  if (name === CODEMODE_TOOL && typeof args.code === "string") {
   for (const [, tool, fields] of args.code.matchAll(/\btools\.(agent_mesh|bash)\s*\(\s*\{([^{}]*)\}/g)) {
    if (tool === "agent_mesh" && /\baction\s*:\s*["'`]reply["'`]/.test(fields)) {
     for (const match of fields.matchAll(REPLY_TO_IN_CODE)) tos.add(match[1]!);
    } else if (tool === "bash") {
     const command = /\bcommand\s*:\s*["'`]([^"'`]+)/.exec(fields)?.[1];
     const id = command && AGM_REPLY.exec(command)?.[1];
     if (id) tos.add(id);
    }
   }
  }
  if (name === BASH_TOOL && typeof args.command === "string") {
   const id = AGM_REPLY.exec(args.command)?.[1];
   if (id) tos.add(id);
  }
  if (!tos.size) continue;
  // Script completion alone says nothing about delivery of its nested call.
  const ok = result !== undefined && !messages[result].isError &&
   (name !== CODEMODE_TOOL || (tos.size === 1 && /^\s*queued\b/im.test(extractText(messages[result].content))));
  for (const replyTo of tos) out.push({ replyTo, ok, m });
 }
 return out;
}

/** Split an agent_mesh entry into its messages: a header at column 0 opens a block and names the sender; an indented line never does. */
export function peerBlocks(text: string): PeerBlock[] {
 const out: PeerBlock[] = [];
 let current: PeerBlock | null = null;
 for (const raw of text.split(NL)) {
  const header = MESH_HEADER_RE.exec(raw.replace(MESH_LABEL_RE, ""));
  if (header) {
   current = { from: header[2].trim(), body: "", id: header[1] };
   out.push(current);
   continue;
  }
  const legacy = LEGACY_MESH_HEADER_RE.exec(raw.replace(MESH_LABEL_RE, "").trim());
  if (legacy && !current) {
   current = { from: legacy[1].trim(), body: "", id: null };
   out.push(current);
   continue;
  }
  if (current) current.body += (raw.startsWith("  ") ? raw.slice(2) : raw) + NL;
 }
 return out.map((block) => ({
  from: block.from.replace(/[^\w .@-]/g, "").slice(0, 64),
  body: block.body.replace(/\n+$/, ""),
  id: block.id ?? null,
 }));
}

// ── Observed facts (spec 4.3) ───────────────────────────────────────────────

const RUN_PREFERRED_RE = /test|build|lint|tsc|check/;
const FACT_CAP = 20;

// A scoped green run can support its own outcome, not an assertion about the entire suite.
export const SUITE_CLAIM = /\b(?:(?:all|every|full|whole|entire|complete)\s+(?:the\s+)?(?:\d+\s+)?(?:tests?|checks?|suites?|passed)|(?:test\s+)?suite\s+pass(?:ed|es)?)\b|(?:tüm|bütün)\s+(?:test|kontrol)/iu;

/** All errors, the last run per command, and the latest free-form success per tool. */
function observedFacts(messages: LlmMessage[], errors: ToolEvidence["errors"], tcIdx: ToolCallIndex) {
 const facts: ObservedFact[] = [];
 const failedResults = new Set(errors.map(error => error.index));
 const resultSignatures = new Map<number, string>();
 const suiteRuns = new Set<number>();
 const push = (fact: Omit<ObservedFact, "id">) => facts.push({ id: "o" + facts.length, ...fact });
 for (const error of errors) {
  const text = error.message.split(NL)[0].slice(0, 160);
  push(error.resolved
   ? { kind: "closed", tool: error.tool, sig: error.operationSignature, text, m: error.resolvedAt ?? error.index, from: error.index }
   : { kind: "open", tool: error.tool, sig: error.operationSignature, text, m: error.index });
 }
 const lastRun = new Map<string, { m: number; ok: boolean; tool: string; nonReplyCommand: boolean }>();
 const freeSuccess = new Map<string, { first: number; last: number }>();
 const scripts = new Map<string, number>();
 for (let i = 0; i < messages.length; i++) {
  const message = messages[i];
  if (message.role !== "toolResult") continue;
  if (message.isError) failedResults.add(i);
  const call = toolCallForResult(tcIdx, message.toolCallId ?? "", i);
  const sig = call && toolOperationSignature(call.name, call.arguments);
  if (!call || !sig || !canMatchOperation(sig)) {
   // A missing or ambiguous call still blocks completion, but can never prove a retry.
   if (message.isError || failedResults.has(i)) resultSignatures.set(i, "orphan" + NUL + i);
   continue;
  }
  const operation = classifyToolOperation(call.arguments, call.name);
  if (operation === "mutate" && !message.isError && NO_OP_RE.test(extractText(message.content))) continue;
  resultSignatures.set(i, sig);
  if (operation === "unknown") {
   if (message.isError) continue;
   const tool = normalizeToolName(call.name);
   scripts.set(sig, i);
   const prior = freeSuccess.get(tool);
   if (prior) prior.last = i;
   else freeSuccess.set(tool, { first: i, last: i });
   continue;
  }
  if (operation !== "execute") continue;
  const text = extractText(message.content);
  const command = shellCommandArgument(call.arguments);
  const ok = message.isError ? isCleanCommandExitOne(text, command) : !hasCommandFailureSignal(text, command);
  if (ok) {
   failedResults.delete(i);
   if (command && /^(?:(?:bun|npm|pnpm|yarn|cargo|dotnet) test|go test \.\/\.\.\.|pytest|node --test|vitest run)$/.test(command.trim())) suiteRuns.add(i);
  } else failedResults.add(i);
  lastRun.set(sig, { m: i, ok, tool: call.name, nonReplyCommand: !!command && !AGM_REPLY.test(command) });
 }
 for (const [tool, { first, last }] of freeSuccess) {
  push({ kind: "run", tool, sig: resultSignatures.get(last), text: first === last ? "first success" : "last success", m: last, ok: true });
  scripts.delete(resultSignatures.get(last)!);
 }
 const runs = [...lastRun.entries()].sort((a, b) => Number(RUN_PREFERRED_RE.test(b[0])) - Number(RUN_PREFERRED_RE.test(a[0])));
 for (const [, run] of runs) {
  push({ kind: "run", sig: resultSignatures.get(run.m), text: run.ok ? "passed" : "failed", ...run });
 }
 // Only the prompt is capped. A later run still decides the issue even if no run fits.
 const promptFacts = facts.slice(0, Math.max(errors.length, FACT_CAP));
 for (const [tool, { first, last }] of freeSuccess) {
  if (first !== last) push({ kind: "run", tool, sig: resultSignatures.get(first), text: "first success", m: first, ok: true });
  if (scripts.get(resultSignatures.get(first)!) === first) scripts.delete(resultSignatures.get(first)!);
 }
 for (const [sig, m] of scripts) push({ kind: "run", tool: sig.split(NUL, 2)[1], sig, text: "passed", m, ok: true });
 return { promptFacts, failedResults, resultSignatures, suiteRuns, facts: facts.sort((a, b) => a.m - b.m) };
}

// ── Literal index and steering candidates (spec 4.1) ────────────────────────


export interface LiteralIndex {
 literals: Map<string, BlockLiteral>;
 steering: SteeringCandidate[];
 /** every peer block and live user message, with who said it */
 quotes: SaidCandidate[];
 paths: Set<string>;
 commands: Set<string>;
}

/** A peer block or a live user message of the window: what the history may quote, and who said it. */
export interface SaidCandidate {
 text: string;
 /** The numbered transcript is clipped before cross-block redaction can shorten the quote. */
 transcriptClipped?: boolean;
 from: string;
 /** who said it, read from the message itself; a name parsed out of the text is never trusted for this */
 origin: "peer" | "user";
 /** the message index in the window */
 m: number;
 messageId?: string;
}

function isSlashCommand(text: string): boolean {
 const name = /^\/([^\s/]*)(?:\s|$)/.exec(text)?.[1];
 if (name === undefined) return false;
 // A lone segment can be a root file. A dot alone is not enough: commands like /speckit.plan exist.
 return name.includes(":") || (!name.startsWith(".") && !isLikelyFileRef(name));
}

/** A user turn in the user's own live words: not a host summary, an injected message, a slash command or carried non-live text. */
export function isLiveUserTurn(message: LlmMessage, text: string): boolean {
 return !HISTORY_SUMMARY_RE.test(text) && !isInjectedMessage(message, text) && Boolean(text.trim()) && !isSlashCommand(text) && !isNonLiveConstraintText(text);
}

/** Identical words from different speakers do not carry the same authority. */
export function literalKey({ role, origin, from, messageId, text }: BlockLiteral): string {
 return [role, origin, from, messageId, text].join(NUL);
}

/** Every live user message and every agent_mesh block is a constraint source; paths and commands come from tool-call arguments. */
export function literalIndex(messages: LlmMessage[], entryIds: readonly (string | null)[], scrubText: (text: string) => string): LiteralIndex {
 const literals = new Map<string, BlockLiteral>();
 const steering: SteeringCandidate[] = [];
 const quotes: SaidCandidate[] = [];
 const paths = new Set<string>();
 const commands = new Set<string>();
 const seen = new Map<string, BlockLiteral>();
 const add = (text: string, m: number, role: BlockLiteral["role"], origin: BlockOrigin, from?: string, messageId?: string): void => {
  const literal = { text, entryId: entryIds[m] ?? "", role, origin, ...(from ? { from } : {}), ...(messageId ? { messageId } : {}) };
  const key = literalKey(literal);
  const previous = seen.get(key);
  if (previous) {
   if (origin === "user" && literal.entryId) previous.entryId = literal.entryId;
   return;
  }
  seen.set(key, literal);
  literals.set("L" + literals.size, literal);
 };
 for (let i = 0; i < messages.length; i++) {
  const message = messages[i];
  if (message.customType === AGENT_MESH_TYPE) {
   for (const block of peerBlocks(extractText(message.content))) {
    steering.push({ m: i, origin: "peer", from: block.from });
    quotes.push({ text: scrubText(meshWords(block.body, block.from)), from: block.from, origin: "peer", m: i, ...(block.id ? { messageId: block.id } : {}) });
    add(scrubText(block.body), i, "constraint", "peer", block.from, block.id ?? undefined);
   }
   continue;
  }
  if (message.role === "user") {
   const text = extractText(message.content);
   // A host compaction summary is not a user turn: it grants no authority and contributes no literal.
   // Its Constraints section is partly the previous model's inference, and a user origin would launder that.
   if (isLiveUserTurn(message, text)) {
    steering.push({ m: i, origin: "user" });
    const scrubbed = scrubText(text);
    const clipped = text.length > USER_TRANSCRIPT_CAP || message.customType !== undefined;
    quotes.push({ text: scrubbed, from: "user", origin: "user", m: i, ...(clipped ? { transcriptClipped: true } : {}) });
    add(scrubbed, i, "constraint", "user");
   }
  }
  for (const call of toolCallsOf(message)) {
   const path = extractToolPath(call.arguments);
   if (path) { paths.add(path); add(path, i, "path", "model"); }
   const command = shellCommandArgument(call.arguments);
   if (command) { commands.add(command); add(command, i, "command", "model"); }
  }
 }
 return { literals, steering, paths, commands, quotes };
}

// ── The scan ────────────────────────────────────────────────────────────────

export function scanWindow(input: ScanInput): ScanResult {
 const { messages, entryIds } = input;
 const { tcIdx, fileOps, errors } = input.toolEvidence?.messages === messages ? input.toolEvidence : collectToolEvidence(messages);
 const index = literalIndex(messages, entryIds, input.scrubText);
 const { facts, promptFacts, failedResults, resultSignatures, suiteRuns } = observedFacts(messages, errors, tcIdx);
 const customOmitted: Record<string, number> = {};
 for (const message of messages) {
  const custom = message.customType;
  if (custom !== undefined && omittedFromMap(custom)) customOmitted[custom] = (customOmitted[custom] ?? 0) + 1;
 }
 return {
  ...scanBatches(input), facts, promptFacts, failedResults, resultSignatures, suiteRuns, literals: index.literals, steering: index.steering, quotes: index.quotes, paths: index.paths, commands: index.commands,
  tcIdx, fileOps, errors, counters: { customOmitted },
 };
}

export function scanBatches(input: ScanInput) {
 const { messages, entryIds, branch } = input;
 const anchors = anchorEntryIds(branch, input.navigationEnabled);
 const anchorAt = new Set<number>();
 messages.forEach((message, i) => {
  const id = entryIds[i];
  if (id && anchors.has(id)) anchorAt.add(i);
  if (input.navigationEnabled && message.customType === ANCHOR_CUSTOM_TYPE) anchorAt.add(i);
 });
 const lines = messages.map(renderForMap);
 const ranges = packBatches(messages, input.estimator, input.batchMaxTokens, input.maxMaps, (i) => anchorAt.has(i), lines);
 // A batch goes out as packed. The packer sized it on the map's own view, and the map and the reducer cite its
 // m numbers: a rewrite moves evidence and a cut drops it. A batch the model cannot hold is skipped at the call.
 const batches: ScanResult["batches"] = ranges.map(({ from, to }) => {
  const mapText = numbered(lines.slice(from, to), from);
  return { startIndex: from, endIndex: to, tokenEstimate: input.estimator.text(mapText), topic: "window", priority: "normal", messages: messages.slice(from, to), mapText };
 });
 return { batches, mapInputTokens: batches.reduce((sum, batch) => sum + batch.tokenEstimate, 0) };
}
