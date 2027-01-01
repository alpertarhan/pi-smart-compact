/** Session-local, append-only context edits. Original evidence stays in Pi's JSONL. */
import { isDeepStrictEqual } from "node:util";
import {
  buildSessionProjection, type ProjectedSessionEntry, type SessionBoundaryDraft, type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { ModelCostRates, ToolCall, ToolResultMessage } from "@earendil-works/pi-ai";
import { isPlainObject } from "../../../shared/src/utils/type-guards.ts";
import type { SmartCompactDetails } from "../../../shared/src/types.ts";
import { AGENT_MESH_TYPE, AUTO_TRIM_BREAK_EVEN_REQUESTS, TRIM_MARKER_MAX_CHARS, TRIM_MARKER_MAX_LINES, TRIM_RISK_LINE_RE } from "../../../shared/src/constants.ts";
import {
  CODEMODE_TOOL, extractToolPath, fileOperationPaths, isArchivableToolResult, isProcessReadTool, isReadOnlyResearchTool,
  isRemovableResearchCall, isShellTool, normalizeToolName, toolCallSubject,
} from "../domain/tool-semantics.ts";
import { contextMessageEntries } from "../infra/ai-messages.ts";
import { extractText, flattenToolCallBlock, type FlatToolCall } from "../utils/extraction.ts";
import { makeTokenEstimator } from "../../../shared/src/utils/tokens.ts";
import { fingerprintContext } from "./pending-slot.ts";
import { lastAnchorBoundary } from "../../../shared/src/app/navigation-data.ts";
import { digest } from "./tool-artifacts.ts";

export const CONTEXT_CONTROL_TYPE = "smart-compact-context";
const CONTEXT_REPORT_TYPE = "smart-compact-rewind";
export const ATTENTION_CUSTOM_TYPE = "smart-compact-attention";
export const MAX_CONTEXT_EDITS = 512;
const MAX_TRIM_EDITS = 32;
// 2 KB keeps every edit worth ≥1.6 KB after its ≤400-char marker while reaching ~60% of output volume (4 KB: ~33%).
const MIN_TRIM_CHARS = 2_048;
/** A superseded read is trimmed for correctness (stale content), not savings,
 * so its floor is far lower; the marker names the staleness either way. */
const MIN_SUPERSEDED_TRIM_CHARS = 512;
const KEEP_RECENT_TURNS = 4;
/** Per-line digest budget so a long first line cannot crowd out risk lines. */
const TRIM_DIGEST_LINE_CHARS = 100;
const TRIM_RISK_LINES = 3;
export const MIN_AUTO_TRIM_SAVING_CHARS = 16_384;
export const AUTO_TRIM_COOLDOWN_TURNS = 8;

export interface ContextCheckpoint {
  id: string;
  label: string;
  sessionId: string;
  originId: string;
  snapshot: ReturnType<typeof fingerprintContext>;
}

/** Why a trim was committed: context pressure, warm-cache break-even, cold-cache apply, or an explicit request. */
export type TrimCause = "pressure" | "break-even" | "cold" | "manual" | "agent";
const TRIM_CAUSES: readonly unknown[] = ["pressure", "break-even", "cold", "manual", "agent"] satisfies TrimCause[];

/** Content evidence for an archived output at commit time; `references` stays the authorization list. */
export interface ArchiveRecord { id: string; sha256: string; chars: number }

type ControlData =
  | { version: 1; action: "checkpoint"; checkpoint: ContextCheckpoint }
  | { version: 1; action: "trim"; references: string[]; archives?: ArchiveRecord[]; cause?: TrimCause }
  | { version: 1; action: "rewind"; references: string[]; archives?: ArchiveRecord[] };

function controlData(entry: SessionEntry): ControlData | null {
  // A compaction carries its own trim record, so the outputs it shortened are readable from the next request on.
  const source = entry.type === "compaction" ? isPlainObject(entry.details) ? entry.details.keptTrim : null
    : entry.type === "custom" && entry.customType === CONTEXT_CONTROL_TYPE ? entry.data : null;
  const data = source as Partial<ControlData> | null | undefined;
  if (!data || data.version !== 1) return null;
  if (data.action === "checkpoint") {
    const cp = data.checkpoint;
    if (cp && typeof cp.id === "string" && cp.id.length <= 128 && typeof cp.label === "string" && cp.label.length <= 120
      && typeof cp.originId === "string" && cp.originId.length <= 128 && typeof cp.sessionId === "string"
      && cp.snapshot && Number.isSafeInteger(cp.snapshot.messageCount) && cp.snapshot.messageCount >= 0
      && typeof cp.snapshot.hash === "string" && /^[a-f0-9]{64}$/.test(cp.snapshot.hash)) return data as ControlData;
  } else if ((data.action === "trim" || data.action === "rewind") && Array.isArray(data.references)
    && data.references.length <= MAX_CONTEXT_EDITS && data.references.every(id => typeof id === "string" && id.length <= 128)
    && (!("archives" in data) || (Array.isArray(data.archives) && data.archives.length <= MAX_CONTEXT_EDITS
      && data.archives.every((item: Partial<ArchiveRecord> | null) => item && typeof item.id === "string" && item.id.length <= 128
        && typeof item.sha256 === "string" && /^[a-f0-9]{64}$/.test(item.sha256) && Number.isSafeInteger(item.chars) && item.chars! >= 0)))
    && (data.action !== "trim" || !("cause" in data) || TRIM_CAUSES.includes(data.cause))) {
    return data as ControlData;
  }
  return null;
}

export function contextControlEntry(data: ControlData): SessionBoundaryDraft {
  return { type: "custom", customType: CONTEXT_CONTROL_TYPE, data };
}

/** Other handlers can interleave metadata or override an edit even after the rewind control. */
export function matchesRewind(expected: SessionBoundaryDraft[], appended: SessionEntry[], branch: SessionEntry[], prefixLength: number): boolean {
  let protectedIds: Set<string> | undefined;
  const targets = new Set(expected.flatMap(entry => entry.type === "context_edit" ? [entry.targetId] : []));
  let index = 0;
  for (const entry of appended) {
    const draft = expected[index];
    if (entry.type === "context_edit") {
      if (!targets.has(entry.targetId)) {
        protectedIds ??= new Set(branch.slice(0, prefixLength).map(entry => entry.id));
        if (protectedIds.has(entry.targetId)) return false;
        continue;
      }
      if (draft?.type !== "context_edit" || entry.targetId !== draft.targetId) return false;
      // Pi expands string replacements on tool results to text blocks.
      const content = draft.replacement?.content;
      if (!isDeepStrictEqual(entry.replacement, draft.replacement) && !(typeof content === "string"
        && isDeepStrictEqual(entry.replacement, { content: [{ type: "text", text: content }] }))) return false;
    } else if (entry.type === "custom_message" && entry.customType === CONTEXT_REPORT_TYPE) {
      if (draft?.type !== "custom_message" || entry.display !== draft.display
        || entry.content !== draft.content || entry.details !== draft.details) return false;
      targets.add(entry.id);
    } else if (entry.type === "custom" && entry.customType === CONTEXT_CONTROL_TYPE) {
      if (draft?.type !== "custom" || !isDeepStrictEqual(controlData(entry), draft.data)) return false;
    } else {
      if (entry.type === "compaction" || entry.type === "branch_summary" || (entry.type === "message" && draft)) return false;
      continue;
    }
    index++;
  }
  return index === expected.length;
}

export function invalidCheckpoint(reason = "No active checkpoint."): string {
  return reason + " Do not retry or rebase this checkpoint. Carry only available findings into your normal response.";
}

/**
 * Memoized `inspectContext`.
 *
 * The branch walk is O(branch) and `planContextTrim`, `contextEvidence` and
 * the per-`message_end` attention note all run it repeatedly on an unchanged
 * branch. Pi's session log is append-only, so `(sessionId, length, lastEntryId)`
 * identifies the exact branch state: same key ⇒ same walk result. Callers must
 * treat the returned object as immutable — the memo hands out shared Sets/Maps.
 */
const INSPECT_MEMO_MAX = 8;
const inspectMemo = new Map<string, { length: number; lastId: string; result: ReturnType<typeof inspectContextWalk> }>();

/** Test hook: number of sessions currently memoized. */
export function _inspectContextMemoSizeForTests(): number {
  return inspectMemo.size;
}

/** Test hook: drop all memoized inspection results. */
export function clearInspectContextMemo(): void {
  inspectMemo.clear();
}

export function inspectContext(branch: SessionEntry[], sessionId: string) {
  const lastId = branch.at(-1)?.id ?? "";
  const hit = inspectMemo.get(sessionId);
  if (hit && hit.length === branch.length && hit.lastId === lastId) return hit.result;
  const result = inspectContextWalk(branch, sessionId);
  if (!inspectMemo.has(sessionId)) {
    while (inspectMemo.size >= INSPECT_MEMO_MAX) {
      const oldest = inspectMemo.keys().next().value;
      if (oldest === undefined) break;
      inspectMemo.delete(oldest);
    }
  }
  inspectMemo.set(sessionId, { length: branch.length, lastId, result });
  return result;
}

function inspectContextWalk(branch: SessionEntry[], sessionId: string) {
  let checkpoint: ContextCheckpoint | null = null;
  let checkpointIndex = -1;
  let invalidReason: string | undefined;
  const references = new Set<string>();
  const archives = new Map<string, Omit<ArchiveRecord, "id">>();
  for (let index = 0; index < branch.length; index++) {
    const entry = branch[index];
    const data = controlData(entry);
    // A foreign edit revokes raw recovery; only a following owned archive record re-authorizes it.
    if (entry.type === "context_edit") references.delete(entry.targetId);
    if (data?.action === "checkpoint") {
      checkpoint = data.checkpoint;
      checkpointIndex = index;
      invalidReason = undefined;
    } else if (data) {
      const recorded = new Map(data.archives?.map(({ id, sha256, chars }) => [id, { sha256, chars }]));
      // The newest owned record listing an id decides its hash; a record without one (legacy) clears it.
      for (const id of data.references) {
        references.add(id);
        const archive = recorded.get(id);
        if (archive) archives.set(id, archive); else archives.delete(id);
      }
      if (data.action === "rewind") { checkpoint = null; checkpointIndex = -1; invalidReason = undefined; }
    } else if (entry.type === "custom" && entry.customType === CONTEXT_CONTROL_TYPE) {
      checkpoint = null;
      invalidReason = "Checkpoint metadata is invalid.";
    }
  }
  if (checkpoint) {
    const { originId } = checkpoint;
    const earlier = branch.slice(0, checkpointIndex);
    const suffix = branch.slice(checkpointIndex + 1);
    const edited = new Set(suffix.flatMap(entry => entry.type === "context_edit" ? [entry.targetId] : []));
    if (checkpoint.sessionId !== sessionId || !earlier.some(entry => entry.id === originId)) {
      invalidReason = "Checkpoint belongs to a different session or branch.";
    } else if (suffix.some(entry => entry.type === "compaction" || entry.type === "branch_summary")) {
      invalidReason = "Compaction or branch navigation occurred after the checkpoint.";
    } else if (suffix.some(entry => entry.type === "message" && entry.message.role === "user")) {
      invalidReason = "New user instructions arrived after the checkpoint.";
    } else if (edited.size && earlier.some(entry => edited.has(entry.id))) {
      // A later edit can restore identical bytes, but cannot undo an intervening prefix change.
      invalidReason = "The checkpoint's earlier context has changed.";
    } else {
      const prefix = contextMessageEntries(branch).slice(0, checkpoint.snapshot.messageCount);
      const current = fingerprintContext(prefix);
      if (current.messageCount !== checkpoint.snapshot.messageCount || current.hash !== checkpoint.snapshot.hash) {
        invalidReason = "The checkpoint's earlier context has changed.";
      }
    }
  }
  return { checkpoint: invalidReason ? null : checkpoint, checkpointIndex, invalidReason: invalidReason && invalidCheckpoint(invalidReason), references, archives };
}

/** Pi records executed calls, not their results. A script's output is one indivisible archive. */
function safeScript(result: ToolResultMessage, admit: (call: FlatToolCall) => boolean): boolean {
  const nested = result.nestedCalls;
  if (result.toolName !== CODEMODE_TOOL || nested?.complete !== true || !Array.isArray(nested.calls) || !nested.calls.length) return false;
  for (const [index, child] of nested.calls.entries()) {
    if (child?.id !== result.toolCallId + "/" + (index + 1) || child.status !== "ok" || child.argumentsBytes !== undefined
      || !isPlainObject(child.arguments)) return false;
    const { name, arguments: args } = child;
    if (normalizeToolName(name) === "read" && !extractToolPath(args)?.trim()) return false;
    // Trim admits any shell, as for a direct call: only its old output goes. Rewind admits proven reads alone.
    if (!isArchivableToolResult(name, args) || !admit({ name, arguments: args })) return false;
  }
  return true;
}

// Duplicate IDs within one batch cannot establish which call owns each result.
function callsById(calls: ToolCall[]): Map<string, ToolCall> | undefined {
  const byId = new Map(calls.map(call => [call.id, call]));
  return byId.size === calls.length ? byId : undefined;
}

/**
 * Complete call/result groups whose every call passes `admit`, mapped to each result's call
 * block (undefined for the assistant entry). One failing or non-text result keeps the whole group.
 */
function toolGroups(branch: SessionEntry[], admit: (call: FlatToolCall) => boolean): Map<string, ToolCall | undefined> {
  const ids = new Map<string, ToolCall | undefined>();
  const projected = buildSessionProjection(branch).entries;
  for (let index = 0; index < projected.length; index++) {
    const { sourceEntry, messages } = projected[index];
    const message = messages[0];
    if (sourceEntry.type !== "message" || message?.role !== "assistant"
      || !["stop", "toolUse"].includes(message.stopReason)) continue;
    const calls = message.content.filter(block => block.type === "toolCall");
    if (!calls.every(block => {
      if (block.name === CODEMODE_TOOL) return true; // checked against the matching result below
      const flat = flattenToolCallBlock(block);
      return flat.length > 0 && flat.every(admit);
    })) continue;
    const pending = callsById(calls);
    if (!pending) continue;
    const results: [string, ToolCall][] = [];
    let unsafe = false;
    for (let next = index + 1; next < projected.length; next++) {
      const candidate = projected[next];
      const msg = candidate.messages[0];
      if (msg?.role === "assistant" || msg?.role === "user") break;
      const call = msg?.role === "toolResult" ? pending.get(msg.toolCallId) : undefined;
      if (msg?.role !== "toolResult" || !call) continue;
      if (msg.isError || msg.content.some(block => block.type !== "text")
        || (call.name === CODEMODE_TOOL ? !safeScript(msg, admit) : msg.toolName === CODEMODE_TOOL)) unsafe = true;
      pending.delete(msg.toolCallId);
      results.push([candidate.sourceEntry.id, call]);
    }
    if (!unsafe && pending.size === 0) {
      ids.set(sourceEntry.id, undefined);
      for (const [id, call] of results) ids.set(id, call);
    }
  }
  return ids;
}

function researchGroups(branch: SessionEntry[]) {
  return toolGroups(branch, call => isRemovableResearchCall(call.name, call.arguments));
}

/** Keep complete call/result groups, including all siblings if any tool may have side effects. */
export function removableResearch(branch: SessionEntry[]): Set<string> {
  return new Set(researchGroups(branch).keys());
}

function digestLine(line: string, max = TRIM_DIGEST_LINE_CHARS): string {
  const clean = line.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const cut = /[\ud800-\udbff]/.test(clean[max - 2] ?? "") ? max - 2 : max - 1;
  return clean.slice(0, cut) + "…";
}

/**
 * Deterministic trim marker: a retrieval line, then the call's subject (with an optional note),
 * the first output line and up to three risk lines, bounded by TRIM_MARKER_MAX_LINES / TRIM_MARKER_MAX_CHARS.
 */
export function buildTrimMarker(input: { toolName: string; entryId: string; text: string; call?: { name: string; arguments: unknown }; note?: string }): string {
  const { toolName, entryId, text, call, note } = input;
  const args = call?.arguments && typeof call.arguments === "object" ? call.arguments as Record<string, unknown> : {};
  // A source id alone cannot reproduce a range or reach a parent session. Keep the page's own archive in those cases.
  const plainRead = call && normalizeToolName(call.name) === "smart_context" && args.action === "read"
    && (args.scope === undefined || args.scope === "session") && (args.offset === undefined || args.offset === 0)
    && args.line === undefined && args.limit === undefined;
  const origin = plainRead && typeof args.id === "string" && /^[\w.:-]{1,64}$/.test(args.id) && !args.id.endsWith(".") ? args.id : "";
  const head = origin
    ? `[Archived smart_context read of id=${origin}, ${text.length} chars. Retrieve with smart_context action=read id=${origin}.]`
    : `[Archived ${digestLine(toolName, 64)} output, ${text.length} chars. Retrieve with smart_context action=read id=${entryId}.]`;
  const suffix = note ? " " + digestLine(note, 48) : "";
  const subject = call ? digestLine(toolCallSubject(call.name, args) ?? "", TRIM_DIGEST_LINE_CHARS - suffix.length) : "";
  const lines = subject ? [subject + suffix] : [];
  const seen = new Set<string>();
  let risks = 0;
  for (const raw of text.split("\n")) {
    if (lines.length + 1 >= TRIM_MARKER_MAX_LINES || risks >= TRIM_RISK_LINES) break;
    const first = seen.size === 0;
    if (!first && !TRIM_RISK_LINE_RE.test(raw)) continue;
    const line = digestLine(raw);
    if (!line || seen.has(line)) continue;
    seen.add(line);
    if (first) lines.push("> " + line);
    else { lines.push("! " + line); risks++; }
  }
  return boundedMarker(head, lines);
}

/** The retrieval line plus digest lines, dropping lines from the end to fit TRIM_MARKER_MAX_CHARS. */
function boundedMarker(head: string, lines: string[]): string {
  let marker = head;
  for (const line of lines) {
    const room = TRIM_MARKER_MAX_CHARS - marker.length - 1;
    if (line.length <= room) { marker += "\n" + line; continue; }
    if (room >= 16) marker += "\n" + digestLine(line, room);
    break;
  }
  return marker;
}

/** Old results a trim may archive: read-only, shell or process-read groups, never side-effecting siblings. */
function archivableResults(branch: SessionEntry[]): Map<string, ToolCall> {
  const groups = toolGroups(branch, call => isReadOnlyResearchTool(call.name, call.arguments) || isShellTool(call.name)
    || isProcessReadTool(call.name, call.arguments));
  const results = new Map<string, ToolCall>();
  for (const [id, call] of groups) {
    if (call && (call.name === CODEMODE_TOOL || flattenToolCallBlock(call).every(flat => isArchivableToolResult(flat.name, flat.arguments)))) {
      results.set(id, call);
    }
  }
  return results;
}

/** Other extensions' message types a trim may archive; see noticeLines. */
const PROCESS_NOTICE_TYPE = "ad-process:notification";

/**
 * Marker lines an old custom message must keep, or undefined when it stays whole. A process
 * notification keeps name, id and status; an agent-mesh delivery qualifies only once answered
 * (peers reply and retry by its id) and keeps id, sender and first line. Missing fields fail closed.
 */
function noticeLines(message: Extract<ProjectedSessionEntry["messages"][number], { role: "custom" }>, answered: ReadonlySet<string>): string[] | undefined {
  const details = (message.details && typeof message.details === "object" ? message.details : {}) as Record<string, unknown>;
  const field = (key: string) => typeof details[key] === "string" && details[key] !== "" ? details[key] as string : undefined;
  if (message.customType === PROCESS_NOTICE_TYPE) {
    const name = field("processName"), id = field("processId"), summary = field("summary");
    if (!name || !id || !summary) return undefined;
    const exit = typeof details.exitCode === "number" ? " " + details.exitCode : "";
    return [digestLine(`process ${name} (${id}) ${field("status") ?? field("kind") ?? "event"}${exit}`), "> " + digestLine(summary)];
  }
  if (message.customType === AGENT_MESH_TYPE) {
    const id = field("id"), from = field("from_name") ?? field("from");
    const first = field("text")?.split("\n").find(line => line.trim());
    if (!id || !from || !first || !answered.has(id)) return undefined;
    return [digestLine(`answered agent-mesh message ${id} from ${from}`), "> " + digestLine(first)];
  }
  return undefined;
}

/**
 * Archivable custom messages in the projection with their markers. A delivery counts as answered
 * only by a later direct `agent_mesh` reply call whose `reply_to` is its id and whose result succeeded.
 */
function archivableNotices(projection: ProjectedSessionEntry[]): Map<string, { text: string; marker: string }> {
  const notices = new Map<string, { text: string; marker: string }>();
  const succeeded = new Set<string>();
  const answered = new Set<string>();
  // Backwards, so each delivery sees only replies that came after it.
  for (let index = projection.length - 1; index >= 0; index--) {
    const { sourceEntry, messages } = projection[index]!;
    const message = messages[0];
    if (message?.role === "toolResult" && !message.isError && normalizeToolName(message.toolName) === "agent_mesh") succeeded.add(message.toolCallId);
    if (message?.role === "assistant") {
      for (const block of message.content) {
        if (block.type === "toolCall" && succeeded.has(block.id) && block.arguments?.action === "reply"
          && typeof block.arguments.reply_to === "string") answered.add(block.arguments.reply_to);
      }
    }
    if (message?.role !== "custom" || sourceEntry.type !== "custom_message"
      || (typeof message.content !== "string" && message.content.some(block => block.type !== "text"))) continue;
    const lines = noticeLines(message, answered);
    if (!lines) continue;
    const text = extractText(message.content);
    const head = `[Archived ${digestLine(message.customType, 64)} message, ${text.length} chars. Retrieve with smart_context action=read id=${sourceEntry.id}.]`;
    notices.set(sourceEntry.id, { text, marker: boundedMarker(head, lines) });
  }
  return notices;
}

type Superseded = "edited" | "reread";
/** A session entry never changes, so its marker only changes with the superseded note; the plan runs every turn under pressure. */
const MARKERS = new WeakMap<SessionEntry, { note: string | undefined; marker: string }>();
function resultMarker(entry: SessionEntry, toolName: string, text: string, call: ToolCall, note?: string): string {
  let built = MARKERS.get(entry);
  if (!built || built.note !== note) {
    const flat = flattenToolCallBlock(call);
    built = { note, marker: buildTrimMarker({ toolName, entryId: entry.id, text, call: flat.length === 1 ? flat[0] : undefined, note }) };
    MARKERS.set(entry, built);
  }
  return built.marker;
}
const SUPERSEDED_NOTE: Record<Superseded, string> = { edited: "(superseded: edited later)", reread: "(superseded: read again in full later)" };

/**
 * Results whose read path a later assistant call writes/deletes (`edited`) or reads again in
 * full (`reread`: a plain `read` without `offset`/`limit`; searches, symbol and ranged reads never count).
 */
function supersededResults(projection: ProjectedSessionEntry[], candidates: Map<string, ToolCall>): Map<string, Superseded> {
  const lastWrite = new Map<string, number>();
  const lastRead = new Map<string, number>();
  let lastUnknownWrite = -1;
  projection.forEach(({ messages }, index) => {
    const message = messages[0];
    if (message?.role !== "assistant") return;
    for (const block of message.content) {
      if (block.type !== "toolCall") continue;
      for (const flat of flattenToolCallBlock(block)) {
        const { reads, writes, unknownWrite } = fileOperationPaths(flat.name, flat.arguments);
        for (const path of writes) lastWrite.set(path, index);
        if (unknownWrite) lastUnknownWrite = index;
        const full = normalizeToolName(flat.name) === "read" && flat.arguments.offset == null && flat.arguments.limit == null;
        if (full) for (const path of reads) lastRead.set(path, index);
      }
    }
  });
  const result = new Map<string, Superseded>();
  projection.forEach(({ sourceEntry }, index) => {
    const call = candidates.get(sourceEntry.id);
    const reads = call ? flattenToolCallBlock(call).flatMap(flat => fileOperationPaths(flat.name, flat.arguments).reads) : [];
    if (reads.length && lastUnknownWrite > index) result.set(sourceEntry.id, "edited");
    else if (reads.some(path => (lastWrite.get(path) ?? -1) > index)) result.set(sourceEntry.id, "edited");
    else if (reads.some(path => (lastRead.get(path) ?? -1) > index)) result.set(sourceEntry.id, "reread");
  });
  return result;
}

function hasSignedThinking(messages: ProjectedSessionEntry["messages"]): boolean {
  return messages.some(message => message.role === "assistant" && message.api === "anthropic-messages"
    && message.content.some(block => block.type === "thinking" && Boolean(block.thinkingSignature)));
}

/**
 * Signed Anthropic thinking may bind the entire preceding history, not only its own bytes.
 * With drop_block on the requests, the API drops such a block instead of rejecting (#350).
 */
function thinkingEditReason(branch: SessionEntry[], entries: SessionBoundaryDraft[], readerApi?: string, dropsChangedThinking = false): string | undefined {
  if (dropsChangedThinking || (readerApi && readerApi !== "anthropic-messages")) return;
  const edits = new Map(entries.flatMap(entry => entry.type === "context_edit" ? [[entry.targetId, entry.replacement] as const] : []));
  let changed = false;
  for (const { sourceEntry, messages } of buildSessionProjection(branch).entries) {
    if (edits.has(sourceEntry.id)) {
      changed = true;
      if (edits.get(sourceEntry.id) === null) continue;
    }
    if (changed && hasSignedThinking(messages)) {
      // ponytail: conservatively protect all signed Anthropic thinking; narrow only with a public binding capability.
      return "Cleanup would invalidate retained signed Anthropic thinking, so history stays unchanged. Continue the task; compaction still reduces context.";
    }
  }
}

/** One archivable entry: its original text, the marker replacing it, and the net characters saved. */
interface TrimCandidate { id: string; text: string; marker: string; savedChars: number }

/** Warm-cache inputs for frontier scoring; absent cost keeps the full plan. */
interface TrimEconomy {
  provider?: string;
  model?: string;
  /** Active model's API; cache-miss pricing is keyed on this, not the provider name. */
  api?: string;
  cost?: Partial<ModelCostRates>;
  breakEvenLimit?: number;
}

/**
 * openai-codex lost the whole cached prompt after 6 of 11 observed trims, even with edits 9–30k
 * tokens from the end, so its trims are priced as full-prompt misses, not as a rewritten tail.
 * Keyed on the API, not the provider name: custom provider aliases ride the same
 * codex Responses endpoint, and not every Responses/completions endpoint behaves this way.
 */
export function missesWholePrompt(api?: string): boolean {
  return api === "openai-codex-responses";
}

/**
 * Prefix-drop frontier over position-sorted candidates. Entries after the
 * first edit add savings at zero tail cost — the suffix [first..end] is
 * rewritten once regardless — so dropping only ever helps at the front, and
 * the frontier spans every optimum (a whole-prompt miss makes the cost
 * position-independent, so the full set wins whenever any candidate is
 * feasible). O(branch) precompute, O(1) per candidate.
 * Without cost data or feasible candidates the full set is returned and the
 * callers' existing hold logic decides.
 */
function selectTrimFrontier(
  candidates: TrimCandidate[],
  branch: SessionEntry[],
  economy: TrimEconomy | undefined,
  floorChars: number,
): TrimCandidate[] {
  if (!candidates.length || !economy?.cost) return candidates;
  const messages = contextMessageEntries(branch);
  const indexes = new Map(messages.map((entry, index) => [entry.id, index] as const));
  const estimator = makeTokenEstimator(economy.provider, economy.model);
  const prefixRaw: number[] = new Array(messages.length + 1).fill(0);
  for (let i = 0; i < messages.length; i++) {
    prefixRaw[i + 1] = prefixRaw[i]! + estimator.message(messages[i]!.message);
  }
  const totalRaw = prefixRaw[messages.length]!;
  const wholePrompt = missesWholePrompt(economy.api);
  const limit = economy.breakEvenLimit ?? AUTO_TRIM_BREAK_EVEN_REQUESTS;
  const positioned = candidates
    .map(candidate => {
      const at = indexes.get(candidate.id);
      const message = at === undefined ? undefined : messages[at]!.message;
      let savedTokens = 0;
      if (message) {
        const kept = estimator.message({ ...message, content: [{ type: "text", text: candidate.marker }] });
        savedTokens = Math.max(0, estimator.message(message) - kept);
      }
      return { ...candidate, index: at ?? Number.MAX_SAFE_INTEGER, savedTokens };
    })
    .sort((left, right) => left.index - right.index);
  let bestSuffix = -1;
  let bestChars = -1;
  let suffixTokens = 0;
  let suffixChars = 0;
  for (let j = positioned.length - 1; j >= 0; j--) {
    suffixTokens += positioned[j]!.savedTokens;
    suffixChars += positioned[j]!.savedChars;
    const first = positioned[j]!.index;
    if (first >= messages.length) continue;
    const tail = totalRaw - (wholePrompt ? 0 : prefixRaw[first]!) - suffixTokens;
    const breakEven = trimBreakEvenRequests(economy.cost, suffixTokens, tail);
    if (breakEven === null || breakEven > limit || suffixChars < floorChars) continue;
    // Descending scan + strict comparison keeps the most-dropped plan on ties.
    if (suffixChars > bestChars) {
      bestChars = suffixChars;
      bestSuffix = j;
    }
  }
  return bestSuffix < 0 ? positioned : positioned.slice(bestSuffix);
}

export function planContextTrim(branch: SessionEntry[], afterId?: string, options: { anchorBoundary?: string | null; readerApi?: string; /** The requests of this model and thinking level carry thinking drop_block. */ dropsChangedThinking?: boolean; /** Overrides MIN_AUTO_TRIM_SAVING_CHARS for this plan; callers pass the configured floor. */ minSavingChars?: number; /** Warm-cache inputs for frontier scoring; absent cost keeps the full plan. */ economy?: TrimEconomy } = {}) {
  if (afterId && !branch.some(entry => entry.id === afterId)) throw new Error("Trim boundary is not on the active branch.");
  const candidates = archivableResults(branch);
  // A newly-created anchor may seal only its new region, once, before its first replay.
  const anchorBoundary = options.anchorBoundary === undefined ? lastAnchorBoundary(branch) : options.anchorBoundary;
  if (anchorBoundary && !branch.some(entry => entry.id === anchorBoundary)) throw new Error("Anchor boundary is not on the active branch.");
  const boundaries = [afterId, anchorBoundary].filter((id): id is string => Boolean(id));
  // Keep an active checkpoint's or foreign anchor's prefix stable, including earlier archived outputs.
  const protectedIds = new Set(boundaries.flatMap(id => branch.slice(0, branch.findIndex(entry => entry.id === id) + 1).map(entry => entry.id)));
  const edited = new Set(branch.flatMap(entry => entry.type === "context_edit" ? [entry.targetId] : []));
  const projection = buildSessionProjection(branch).entries;
  const assistantIndexes = projection.flatMap((entry, index) => entry.messages[0]?.role === "assistant" ? [index] : []);
  const cutoff = assistantIndexes.at(-KEEP_RECENT_TURNS) ?? 0;
  const superseded = supersededResults(projection, candidates);
  // Stale outputs go first, but a small one (under the general floor) goes last:
  // it must never take one of the MAX_TRIM_EDITS slots from a large output.
  const rank = (entry: { id: string; text: string }) => {
    const reason = superseded.get(entry.id);
    if (!reason) return 2;
    if (entry.text.length < MIN_TRIM_CHARS) return 3;
    return reason === "edited" ? 0 : 1;
  };
  // Superseded outputs first (edited before reread), each group in branch order; the cap then prefers them.
  const floorChars = options.minSavingChars ?? MIN_AUTO_TRIM_SAVING_CHARS;
  const notices = archivableNotices(projection);
  // A notice before retained signed thinking would make thinkingEditReason refuse the whole plan, so it is no candidate.
  const signedAt = options.dropsChangedThinking || (options.readerApi && options.readerApi !== "anthropic-messages") ? -1 : projection.findLastIndex(entry => hasSignedThinking(entry.messages));
  const eligible = projection.slice(0, cutoff).flatMap(({ sourceEntry, messages }, index): TrimCandidate[] => {
    const message = messages[0];
    const call = candidates.get(sourceEntry.id);
    const notice = notices.get(sourceEntry.id);
    if (protectedIds.has(sourceEntry.id) || edited.has(sourceEntry.id)) return [];
    if (notice) return notice.text.length < MIN_TRIM_CHARS || index < signedAt ? [] : [{ id: sourceEntry.id, ...notice, savedChars: notice.text.length - notice.marker.length }];
    if (!call || message?.role !== "toolResult" || message.isError || message.content.some(block => block.type !== "text")) return [];
    const reason = superseded.get(sourceEntry.id);
    const text = extractText(message.content);
    if (text.length < (reason ? MIN_SUPERSEDED_TRIM_CHARS : MIN_TRIM_CHARS)) return [];
    const marker = resultMarker(sourceEntry, message.toolName, text, call, reason && SUPERSEDED_NOTE[reason]);
    if (text.length - marker.length <= 0) return [];
    return [{ id: sourceEntry.id, text, marker, savedChars: text.length - marker.length }];
  }).sort((left, right) => rank(left) - rank(right)).slice(0, MAX_TRIM_EDITS);
  const chosen = selectTrimFrontier(eligible, branch, options.economy, floorChars);
  const entries: SessionBoundaryDraft[] = [];
  const references: string[] = [];
  const archives: ArchiveRecord[] = [];
  let savedChars = 0;
  for (const { id, text, marker, savedChars: entrySaved } of chosen) {
    entries.push({ type: "context_edit", targetId: id, replacement: { content: marker } });
    references.push(id);
    archives.push({ id, sha256: digest(text), chars: text.length });
    savedChars += entrySaved;
  }
  const blockedReason = thinkingEditReason(branch, entries, options.readerApi, options.dropsChangedThinking);
  if (blockedReason) return { entries: [] as SessionBoundaryDraft[], references: [] as string[], archives: [] as ArchiveRecord[], savedChars: 0,
    automatic: "signed-thinking", cooldownTurns: 0, superseded: 0, blockedReason };
  const supersededCount = chosen.filter(item => superseded.has(item.id)).length;
  if (entries.length) entries.push(contextControlEntry({ version: 1, action: "trim", references, archives }));
  // Branch-persisted cooldown survives reload/fork; never rewrite a cached prefix every turn.
  const lastChange = branch.findLastIndex(entry => {
    const data = controlData(entry);
    return data?.action === "trim" || data?.action === "rewind" || entry.type === "compaction";
  });
  const turnsSinceChange = branch.slice(lastChange + 1).filter(entry => entry.type === "message" && entry.message.role === "assistant").length;
  const cooldownTurns = lastChange < 0 ? 0 : Math.max(0, AUTO_TRIM_COOLDOWN_TURNS - turnsSinceChange);
  const automatic = savedChars < floorChars ? "insufficient-savings" : cooldownTurns > 0 ? "cooldown" : "ready";
  return { entries, references, archives, savedChars, automatic, cooldownTurns, superseded: supersededCount, blockedReason };
}

/** A tool result that compaction keeps as a marker. The marker depends on the entry alone, so it can be rebuilt byte for byte. */
export interface KeptTrim { id: string; key: string; text: string; marker: string }

/** Finds a result in an outgoing request, where entry ids are gone. Some models repeat call ids across turns. */
export function toolResultKey(message: ToolResultMessage): string {
  return message.toolCallId + "@" + message.timestamp;
}

function trimmableResults(branch: SessionEntry[]): KeptTrim[] {
  const calls = archivableResults(branch);
  const edited = new Set(branch.flatMap(entry => entry.type === "context_edit" ? [entry.targetId] : []));
  return buildSessionProjection(branch).entries.flatMap(({ sourceEntry, messages }) => {
    const message = messages[0];
    const call = calls.get(sourceEntry.id);
    if (!call || message?.role !== "toolResult" || edited.has(sourceEntry.id)) return [];
    const text = extractText(message.content);
    return text.length < MIN_TRIM_CHARS ? []
      : [{ id: sourceEntry.id, key: toolResultKey(message), text, marker: resultMarker(sourceEntry, message.toolName, text, call) }];
  });
}

/** Old outputs a compaction may shorten if it keeps them, in branch order: the newest MAX_TRIM_EDITS before the recent turns. */
export function keptTrims(branch: SessionEntry[]): KeptTrim[] {
  const projection = buildSessionProjection(branch).entries;
  const cutoff = projection.flatMap((entry, index) => entry.messages[0]?.role === "assistant" ? [index] : []).at(-KEEP_RECENT_TURNS) ?? 0;
  const old = new Set(projection.slice(0, cutoff).map(entry => entry.sourceEntry.id));
  return trimmableResults(branch).filter(item => old.has(item.id)).slice(-MAX_TRIM_EDITS);
}

/** Has no cause: 11.2.1 rejects unknown ones, and the output would be unreadable after a rollback. */
export function keptTrimRecord(trims: KeptTrim[]): NonNullable<SmartCompactDetails["keptTrim"]> {
  return {
    version: 1, action: "trim", references: trims.map(item => item.id),
    archives: trims.map(item => ({ id: item.id, sha256: digest(item.text), chars: item.text.length })),
  };
}

/** What the newest compaction shortened and no turn has stored yet. */
export function pendingKeptTrim(branch: SessionEntry[]): { compactionId: string; trims: KeptTrim[] } | null {
  const at = branch.findLastIndex(entry => entry.type === "compaction");
  const record = at < 0 ? null : controlData(branch[at]);
  if (record?.action !== "trim") return null;
  const planned = new Set(record.references);
  if (branch.slice(at + 1).some(entry => {
    const later = controlData(entry);
    return later?.action === "trim" && later.references.some(id => planned.has(id));
  })) return null;
  const trims = trimmableResults(branch).filter(item => planned.has(item.id));
  return trims.length ? { compactionId: branch[at].id, trims } : null;
}

/** The markers a request at `until` carried. Once its turn ended, the stored record names exactly what was sent. */
export function carriedKeptTrims(branch: SessionEntry[], until: number): KeptTrim[] {
  const trims = pendingKeptTrim(branch.slice(0, until))?.trims ?? [];
  if (!trims.length) return trims;
  const planned = new Set(trims.map(item => item.id));
  for (const entry of branch.slice(until)) {
    const data = controlData(entry);
    if (data?.action === "trim" && data.references.some(id => planned.has(id))) return trims.filter(item => data.references.includes(item.id));
  }
  return trims;
}

/** Why a trim plan queues nothing, with its numbers, so a skipped cleanup is diagnosable without debug mode. */
export function describeTrimSkip(plan: { entries: unknown[]; savedChars: number; automatic: string; cooldownTurns: number }, floorChars: number): string {
  if (!plan.entries.length) {
    return `No safe cleanup: no eligible archived content. Eligible are tool outputs, process notifications and answered peer messages of at least ${MIN_TRIM_CHARS} chars (${MIN_SUPERSEDED_TRIM_CHARS} for a tool output a later call edited or re-read), older than the last ${KEEP_RECENT_TURNS} turns and after the previous anchor or checkpoint.`;
  }
  if (plan.automatic === "cooldown") return `No safe cleanup yet: cooldown, ${plan.cooldownTurns} more turn(s) after the last context change.`;
  return `No safe cleanup: eligible outputs would save ${plan.savedChars} chars, under the ${floorChars}-char floor.`;
}

/** Tool names of assistant batches after `fromIndex` that a context change keeps, e.g. "bash ×3, edit". */
function keptBatchSummary(branch: SessionEntry[], fromIndex: number, removed: Set<string>): string {
  const counts = new Map<string, number>();
  for (const entry of branch.slice(fromIndex + 1)) {
    if (entry.type !== "message" || entry.message.role !== "assistant" || removed.has(entry.id)) continue;
    for (const block of entry.message.content) {
      if (block.type === "toolCall") counts.set(normalizeToolName(block.name), (counts.get(normalizeToolName(block.name)) ?? 0) + 1);
    }
  }
  return [...counts].map(([name, count]) => count > 1 ? `${name} ×${count}` : name).join(", ");
}

/**
 * Research outputs a rewind leaves inside kept batches (an instruction read, an error or a
 * side-effecting sibling keeps the whole batch): successful text results of removable research
 * calls, at least MIN_TRIM_CHARS long, largest first. Their assistant batch stays byte-identical.
 */
function keptResearchOutputs(branch: SessionEntry[], fromIndex: number, removed: Set<string>, edited: Set<string>) {
  const after = new Set(branch.slice(fromIndex + 1).map(entry => entry.id));
  const outputs: Array<{ id: string; text: string; marker: string }> = [];
  let calls: Map<string, ToolCall> | undefined;
  for (const { sourceEntry, messages } of buildSessionProjection(branch).entries) {
    const message = messages[0];
    if (message?.role === "assistant" || message?.role === "user") {
      calls = message.role === "assistant" && !removed.has(sourceEntry.id)
        ? callsById(message.content.filter(block => block.type === "toolCall"))
        : undefined;
      continue;
    }
    if (message?.role !== "toolResult" || !after.has(sourceEntry.id) || removed.has(sourceEntry.id) || edited.has(sourceEntry.id)
      || message.isError || message.content.some(block => block.type !== "text")) continue;
    const call = calls?.get(message.toolCallId);
    const flat = call ? flattenToolCallBlock(call) : [];
    if (!flat.length || !flat.every(item => isRemovableResearchCall(item.name, item.arguments))) continue;
    const text = extractText(message.content);
    if (text.length < MIN_TRIM_CHARS) continue;
    const marker = buildTrimMarker({
      toolName: message.toolName, entryId: sourceEntry.id, text, call: flat.length === 1 ? flat[0] : undefined, note: "(archived by rewind)",
    });
    outputs.push({ id: sourceEntry.id, text, marker });
  }
  return outputs.sort((left, right) => right.text.length - left.text.length);
}

/** The plan's context edits followed by a trim control entry recording `cause`. */
export function trimEntries(plan: { entries: SessionBoundaryDraft[]; references: string[]; archives: ArchiveRecord[] }, cause: TrimCause): SessionBoundaryDraft[] {
  const edits = plan.entries.filter(entry => entry.type === "context_edit");
  return edits.length ? [...edits, contextControlEntry({ version: 1, action: "trim", references: plan.references, archives: plan.archives, cause })] : [];
}

/**
 * Estimated tokens a trim removes (net of markers) and tokens of the rebuilt tail:
 * every projected message from the first edited target on (from the start for
 * providers that miss the whole prompt), with markers in place.
 */
export function trimTokens(branch: SessionEntry[], entries: SessionBoundaryDraft[], provider?: string, model?: string, api?: string) {
  const markers = new Map(entries.flatMap(entry => entry.type === "context_edit" && typeof entry.replacement?.content === "string"
    ? [[entry.targetId, entry.replacement.content] as const] : []));
  const estimator = makeTokenEstimator(provider, model);
  const projected = contextMessageEntries(branch);
  const first = projected.findIndex(entry => markers.has(entry.id));
  let savedTokens = 0;
  let tailTokens = 0;
  for (const { id, message } of first < 0 ? [] : projected.slice(missesWholePrompt(api) ? 0 : first)) {
    const marker = markers.get(id);
    if (marker === undefined) { tailTokens += estimator.message(message); continue; }
    const kept = estimator.message({ ...message, content: [{ type: "text", text: marker }] });
    savedTokens += estimator.message(message) - kept;
    tailTokens += kept;
  }
  return { savedTokens, tailTokens };
}

/**
 * Requests, counting the trimmed one, after which a warm-cache trim pays back its
 * prefix rewrite: N* = ((w - r) * T) / (r * X), r = cacheRead/input, w = cacheWrite/input
 * (1 when the catalog lists no write surcharge). 0 when cache reads are free; null when
 * the price is unknown.
 */
export function trimBreakEvenRequests(cost: Partial<ModelCostRates> | undefined, savedTokens: number, tailTokens: number): number | null {
  const input = cost?.input;
  if (typeof input !== "number" || !Number.isFinite(input) || input <= 0 || savedTokens <= 0) return null;
  const read = cost?.cacheRead;
  const write = cost?.cacheWrite;
  if (typeof read !== "number" || !Number.isFinite(read) || read < 0) return null;
  const r = read / input;
  const w = typeof write === "number" && Number.isFinite(write) && write > 0 ? write / input : 1;
  return r <= 0 ? 0 : ((w - r) * tailTokens) / (r * savedTokens);
}

export function planContextRewind(branch: SessionEntry[], sessionId: string, checkpointId: string, report: string, readerApi?: string, dropsChangedThinking = false) {
  const state = inspectContext(branch, sessionId);
  if (!state.checkpoint || state.checkpoint.id !== checkpointId) {
    throw new Error(state.invalidReason ?? invalidCheckpoint("No matching active checkpoint."));
  }
  const research = researchGroups(branch);
  // Our pressure hint describes the discarded detour, not the restored context.
  // Use entry provenance, never a text prefix that could match user instructions.
  const targets = branch.slice(state.checkpointIndex + 1).filter(entry => research.has(entry.id)
    || (entry.type === "custom_message" && entry.customType === ATTENTION_CUSTOM_TYPE)).map(entry => entry.id);
  if (targets.length > MAX_CONTEXT_EDITS) throw new Error("Research exceeds the rewind edit limit; compact instead.");
  const targetSet = new Set(targets);
  const edited = new Set(branch.flatMap(entry => entry.type === "context_edit" ? [entry.targetId] : []));
  const references: string[] = [];
  const archives: ArchiveRecord[] = [];
  let mismatched = 0;
  for (const entry of branch) {
    if (!targetSet.has(entry.id) || entry.type !== "message" || entry.message.role !== "toolResult"
      || (edited.has(entry.id) && !state.references.has(entry.id))) continue;
    // Remove the rewind acknowledgment with its group, but don't list it as evidence.
    const call = research.get(entry.id);
    if (call?.name === "smart_context" && call.arguments?.action === "rewind" && entry.message.toolName === call.name) continue;
    const text = extractText(entry.message.content);
    const sha256 = digest(text);
    const recorded = state.archives.get(entry.id);
    // Removing content is still safe; only recovery of text that no longer matches its record is withheld.
    if (recorded && recorded.sha256 !== sha256) { mismatched++; continue; }
    references.push(entry.id);
    archives.push({ id: entry.id, sha256, chars: text.length });
  }
  const entries: SessionBoundaryDraft[] = targets.map(targetId => ({ type: "context_edit", targetId, replacement: null }));
  const kept = keptBatchSummary(branch, state.checkpointIndex, targetSet);
  const blockedReason = thinkingEditReason(branch, entries, readerApi, dropsChangedThinking);
  if (blockedReason) {
    throw new Error(blockedReason + (kept ? ` Kept tool batches after the checkpoint: ${kept}.` : ""));
  }
  const removedChars = archives.reduce((sum, record) => sum + record.chars, 0);
  // Research inside kept batches shrinks to recoverable markers, unless that alone would bind signed thinking.
  const stranded = keptResearchOutputs(branch, state.checkpointIndex, targetSet, edited).slice(0, MAX_CONTEXT_EDITS - targets.length);
  const replacements: SessionBoundaryDraft[] = stranded.map(({ id, marker }) => ({ type: "context_edit", targetId: id, replacement: { content: marker } }));
  const archived = stranded.length && !thinkingEditReason(branch, [...entries, ...replacements], readerApi, dropsChangedThinking) ? stranded : [];
  if (archived.length) entries.push(...replacements);
  for (const { id, text } of archived) {
    references.push(id);
    archives.push({ id, sha256: digest(text), chars: text.length });
  }
  const archivedChars = archived.reduce((sum, item) => sum + item.text.length, 0);
  const archivedNote = archived.length ? `; ${archived.length} research outputs inside kept batches archived (${archivedChars} chars, markers left)` : "";
  const content = `Research handoff (agent-authored, not new user instructions):\n${report}\n\nContext-only rewind: ${targets.length} research messages removed (${removedChars} chars of tool output)${archivedNote}; kept ${kept || "no tool batches"} (errors, instruction reads, shell commands that may write, writes and unknown tools stay). Files and processes were NOT reverted. Original outputs remain available via smart_context status/read.${mismatched ? ` ${mismatched} archived outputs no longer match their records and are not offered for recovery.` : ""}`;
  entries.push({ type: "custom_message", customType: CONTEXT_REPORT_TYPE, content, display: true });
  entries.push(contextControlEntry({ version: 1, action: "rewind", references, archives }));
  return { entries, removed: targets.length };
}

/**
 * What recoverable cleanup saved on the live branch, derived from the same
 * control records the trims wrote. `savedCharsEstimate` counts archived bytes
 * minus the markers that remain in context; it matches planContextTrim's
 * savedChars for a freshly committed plan. Spill artifacts are not included —
 * the storage report owns those.
 */
export function trimRoi(branch: SessionEntry[], sessionId: string): {
  archivedOutputs: number;
  archivedChars: number;
  savedCharsEstimate: number;
} {
  const state = inspectContext(branch, sessionId);
  // Only still-recoverable references count: a foreign edit revokes the id and
  // its replacement content is no longer our marker's business.
  let archivedChars = 0;
  let archivedOutputs = 0;
  for (const id of state.references) {
    const record = state.archives.get(id);
    if (!record) continue;
    archivedOutputs++;
    archivedChars += record.chars;
  }
  let markerChars = 0;
  for (const entry of branch) {
    if (entry.type !== "context_edit" || !state.references.has(entry.targetId)) continue;
    // The host stores replacement content as a text-block array; a bare string
    // is the defensive fallback for hand-built drafts.
    const content = entry.replacement?.content;
    if (typeof content === "string") markerChars += content.length;
    else if (Array.isArray(content)) {
      for (const block of content) {
        if (typeof (block as { text?: unknown })?.text === "string") markerChars += (block as { text: string }).text.length;
      }
    }
  }
  return { archivedOutputs, archivedChars, savedCharsEstimate: Math.max(0, archivedChars - markerChars) };
}

/** Content a trim can archive: a custom message's or a tool result's; nothing else. */
function archivableContent(entry: SessionEntry | undefined) {
  if (entry?.type === "custom_message") return entry.content;
  if (entry?.type === "message" && entry.message.role === "toolResult") return entry.message.content;
  return undefined;
}

/** Explicit, branch-local recovery only; never reveal assistant reasoning or arbitrary session entries. */
export function readContextReference(branch: SessionEntry[], sessionId: string, id: string): string {
  const state = inspectContext(branch, sessionId);
  if (!state.references.has(id)) throw new Error("No archived reference with that ID on the active branch.");
  const entry = branch.find(item => item.id === id);
  const content = archivableContent(entry);
  if (content === undefined || (typeof content !== "string" && content.some(block => block.type !== "text"))) throw new Error("Archived text is unavailable.");
  const text = extractText(content);
  const recorded = state.archives.get(id);
  if (recorded && digest(text) !== recorded.sha256) {
    throw new Error(`Archived text for ${id} no longer matches the record made when it was archived (${recorded.chars} chars then, ${text.length} chars now); the session file may have been edited. Nothing was changed.`);
  }
  return text;
}
