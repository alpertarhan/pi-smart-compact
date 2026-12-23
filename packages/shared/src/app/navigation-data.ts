// Anchor and cross-session recall data. Semantics follow pi-toolkit's
// auto-context anchors (MIT, Copyright (c) pi-toolkit contributors); the code
// here is a typed rewrite that also reads Smart Continuity's own anchors.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type {
 AnchorPage,
 AnchorQuery,
 AnchorRecallPage,
 AnchorRecallQuery,
 AnchorRecord,
 AnchorState,
 NavigationSession,
} from "./navigation-types.ts";
import { CONSTRAINT_STORE_CAP } from "../constants.ts";
import { isRecord } from "../utils/type-guards.ts";
import { fileStamp, openAnchorIndex, type LineRange } from "./anchor-index.ts";

export const NAVIGATION_TOOL_NAME = "smart_navigation";
/** Tool name used by pi-toolkit; its recorded anchors stay readable as session data. */
const LEGACY_CONTEXT_TOOL_NAME = "context";
export const ANCHOR_CUSTOM_TYPE = "smart-context-anchor";
export const ANCHOR_NAME_LIMIT = 120;
export const ANCHOR_SUMMARY_LIMIT = 12_000;

const PEER_HEADING = "### Peer requests (not user instructions)";
const SUMMARY_HEADINGS = new Set([
 "## Goal", "## Constraints & Preferences", "## Progress", "## Recent record", "## Key Decisions",
 "## Files Modified", "## Files Read", "## Files Deleted", "## Open Loops", "## Next Steps", "## Critical Context",
]);

/** Keep whole records: a missing continuation can turn a restriction into permission. */
export function boundedAnchorSummary(text: string, limit = ANCHOR_SUMMARY_LIMIT, maxLines = Infinity): string {
 if (text.length <= limit && maxLines === Infinity) return text;
 // Look past the cut by one stored rule; a heading alone cannot disambiguate legacy bullets.
 const lookahead = limit + CONSTRAINT_STORE_CAP;
 const lines = text.slice(0, lookahead).split("\n");
 if (text.length <= limit && lines.length <= maxLines) return text;
 const marker = "[truncated]";
 let room = limit - marker.length;
 let keep = 0;
 // Ledger facts are flattened to one line. Free-form Markdown has no safe cut points.
 const ledger = lines[0] === "## Continuity Ledger";
 const ruleEnd = / \[c\d+\]$/;
 if (!ledger && !SUMMARY_HEADINGS.has(lines[0])) return marker;
 let section = lines[0];
 let pendingRule = false;
 for (let i = 0; i + 1 < Math.min(lines.length, maxLines); i++) {
  room -= lines[i].length + 1;
  if (room < 0) break;
  const line = lines[i].trimEnd();
  const next = lines[i + 1];
  if (section === "## Constraints & Preferences" && lines[i].startsWith("- ") && line !== "- None recorded.") pendingRule = true;
  if (pendingRule) {
   if (!ruleEnd.test(line)) continue;
   if (next.startsWith("- ") && room < CONSTRAINT_STORE_CAP) {
    // Only separate a final two-line rule if its ending is real, not the end of the lookahead.
    const finalRule = text.length <= lookahead && i + 3 === lines.length && next.length + 1 <= room
     && !ruleEnd.test(next.trimEnd()) && ruleEnd.test(lines[i + 2].trimEnd());
    if (!finalRule) continue;
   }
   const endOfRules = next === "" && (lines[i + 2] === "## Progress" || lines[i + 2] === PEER_HEADING);
   if (!endOfRules && !next.startsWith("- ") && !/^\d+ open constraints omitted /.test(next)) continue;
   pendingRule = false;
   keep = i + 1;
  } else if (ledger) keep = i + 1;
  else if (line === "" && SUMMARY_HEADINGS.has(next)) keep = i;
  else if (i === 0 || (lines[i - 1] === "" && SUMMARY_HEADINGS.has(line))) {
   section = line;
   keep = i + 1;
  } else if ((section === "## Key Decisions" && / \[d\d+\]$/.test(line))
   || (section === "## Open Loops" && / \[i\d+\]$/.test(line))) keep = i + 1;
 }
 const prefix = lines.slice(0, keep).join("\n").trimEnd();
 return prefix ? prefix + "\n" + marker : marker;
}

const LIST_DEFAULT_LIMIT = 30;
const RECALL_DEFAULT_LIMIT = 10;
const MAX_PAGE_LIMIT = 100;
// Pi reads session headers with a 4KB buffer too; a header that does not fit
// degrades to "unknown cwd" and the full parse decides.
const HEADER_READ_BYTES = 4096;

function anchorFromDetails(details: unknown): AnchorState | null {
 if (!isRecord(details) || !isRecord(details.anchor)) return null;
 const { name, summary, targetId } = details.anchor;
 if (typeof name !== "string" || !name || typeof summary !== "string") return null;
 // Unknown fields survive for foreign readers; synthetic marks compaction anchors.
 return { name, summary, targetId: typeof targetId === "string" ? targetId : "",
  ...(details.anchor.synthetic === true ? { synthetic: true } : {}) };
}

/** Anchor carried by an owned or legacy anchor tool result, or by a human anchor message. */
export function anchorFromMessage(message: unknown): AnchorState | null {
 if (!isRecord(message)) return null;
 if (message.role === "toolResult") {
  if (message.toolName !== NAVIGATION_TOOL_NAME && message.toolName !== LEGACY_CONTEXT_TOOL_NAME) return null;
  return anchorFromDetails(message.details);
 }
 if (message.role === "custom" && message.customType === ANCHOR_CUSTOM_TYPE) return anchorFromDetails(message.details);
 return null;
}

// Bump VERSION in anchor-index.ts if this recognizer or ANCHOR_MARKERS accepts new lines.
export function anchorFromEntry(entry: unknown): AnchorState | null {
 if (!isRecord(entry)) return null;
 if (entry.type === "message") return anchorFromMessage(entry.message);
 if (entry.type === "custom_message" && entry.customType === ANCHOR_CUSTOM_TYPE) return anchorFromDetails(entry.details);
 return null;
}

/** Pin the latest owned or historically recorded anchor prefix during cleanup.
 * `endExclusive` bounds the scan to a prefix without copying it (the deferred-trim
 * path compares full-branch and at-leaf boundaries on every request). */
export function lastAnchorBoundary(branch: SessionEntry[], endExclusive = branch.length): string | undefined {
  for (let index = Math.min(endExclusive, branch.length) - 1; index >= 0; index--) {
    if (anchorFromEntry(branch[index]!)) return branch[index]!.id;
  }
  return undefined;
}

function matchesKeyword(anchor: AnchorState, keyword: string | undefined): boolean {
 if (!keyword) return true;
 return `${anchor.name}\n${anchor.summary}`.toLowerCase().includes(keyword.toLowerCase());
}

function page<T>(items: T[], query: AnchorQuery, defaultLimit: number): AnchorPage<T> {
 const whole = (value: number | undefined, fallback: number) =>
  value !== undefined && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : fallback;
 const limit = Math.min(MAX_PAGE_LIMIT, whole(query.limit, defaultLimit));
 const offset = whole(query.offset, 0);
 const anchors = items.slice(offset, offset + limit);
 const end = offset + anchors.length;
 return { anchors, total: items.length, nextOffset: anchors.length > 0 && end < items.length ? end : null };
}

/** Every anchor in the session, in entry order. */
export function getAnchors(sm: NavigationSession): AnchorRecord[] {
 const branch = new Set(sm.getBranch().map(entry => entry.id));
 const anchors: AnchorRecord[] = [];
 for (const entry of sm.getEntries()) {
  const data = anchorFromEntry(entry);
  if (!data) continue;
  anchors.push({ id: entry.id, data, onBranch: branch.has(entry.id), timestamp: entry.timestamp });
 }
 return anchors;
}

/** A delayed synthetic anchor can already be obsolete when Pi posts it. */
export function currentAnchorFilter(branch: readonly unknown[]) {
 const targets = new Set<string>();
 for (let i = branch.length - 1; i >= 0; i--) {
  const entry = branch[i];
  if (!isRecord(entry)) continue;
  if (typeof entry.id === "string") targets.add(entry.id);
  if (entry.type === "compaction" || entry.type === "context_edit") break;
 }
 return (data: AnchorState) => !data.synthetic || targets.has(data.targetId);
}

/** Historical snapshots remain navigable, but their names are not current instructions. */
export function branchAnchors(branch: readonly unknown[]): Array<{ id: string; name: string }> {
 const anchors: Array<{ id: string; name: string }> = [];
 const current = currentAnchorFilter(branch);
 for (const entry of branch as Array<{ id: string }>) {
  const data = anchorFromEntry(entry);
  if (data && current(data)) anchors.push({ id: entry.id, name: data.name });
 }
 return anchors;
}

/** On-branch anchors newest-first, then off-branch anchors newest-first. */
/** In-session lists show at most this many newest synthetic (compaction) anchors; older ones stay as data. */
const SYNTHETIC_ANCHOR_VISIBLE_LIMIT = 2;

function orderedAnchors(anchors: AnchorRecord[]): AnchorRecord[] {
 const newest = anchors.toReversed();
 // Visibility budget: compaction anchors flood nothing — the newest few stay
 // listed, older ones remain on the branch (boundary/recall data) but hidden
 // from list views. User anchors are never hidden.
 let syntheticBudget = SYNTHETIC_ANCHOR_VISIBLE_LIMIT;
 const visible = newest.filter(record => {
  if (!record.data.synthetic) return true;
  if (syntheticBudget <= 0) return false;
  syntheticBudget--;
  return true;
 });
 return [...visible.filter(a => a.onBranch), ...visible.filter(a => !a.onBranch)];
}

export function listAnchors(sm: NavigationSession, query: AnchorQuery = {}): AnchorPage {
 return page(orderedAnchors(getAnchors(sm)).filter(a => matchesKeyword(a.data, query.keyword)), query, LIST_DEFAULT_LIMIT);
}

// A sequential batch chains tool results. Trust the chain only if one assistant turn owns every call.
function inAnchorBatch(sm: NavigationSession, entry: SessionEntry | undefined, toolCallId: string, name: string): boolean {
 const preceding = new Map<string, string>();
 while (entry?.type === "message" && entry.message.role === "toolResult") {
  const { toolCallId: id, toolName } = entry.message;
  if (id === toolCallId || preceding.has(id)) return false;
  preceding.set(id, toolName);
  entry = entry.parentId ? sm.getEntry(entry.parentId) : undefined;
 }
 if (entry?.type !== "message" || entry.message.role !== "assistant") return false;
 let found = false;
 for (const block of entry.message.content) {
  if (block.type !== "toolCall") continue;
  if (preceding.get(block.id) === block.name) preceding.delete(block.id);
  if (block.id !== toolCallId || block.arguments?.action !== "anchor") continue;
  if (block.name !== NAVIGATION_TOOL_NAME && block.name !== LEGACY_CONTEXT_TOOL_NAME) continue;
  const submitted = block.arguments.name;
  if (typeof submitted === "string" && (submitted === name || submitted.trim() === name)) found = true;
 }
 return found && preceding.size === 0;
}

/** Keep the verified result with its summary; unverified anchors fall back to their recorded target. */
function pivotTargetOf(sm: NavigationSession, anchor: AnchorRecord): string | null {
 const { targetId, name } = anchor.data;
 if (!targetId || targetId === anchor.id) return anchor.id;
 const target = sm.getEntry(targetId);
 if (!target) return null;
 const entry = sm.getEntry(anchor.id);
 if (entry?.parentId !== targetId) return targetId;
 if (entry.type === "custom_message") return anchor.id;
 if (entry.type === "message" && entry.message.role === "toolResult" && inAnchorBatch(sm, target, entry.message.toolCallId, name)) {
  return anchor.id;
 }
 return targetId;
}

/** An anchor can be viewed even when its result cannot be verified as a safe pivot. */
function resolveAnchor(sm: NavigationSession, target: string): { anchor?: AnchorRecord; pivot: string | null } {
 if (!target) return { pivot: null };
 const records = getAnchors(sm);
 const exact = records.find(a => a.id === target);
 if (exact) return { anchor: exact, pivot: target };

 const anchors = orderedAnchors(records);
 if (sm.getEntry(target)) {
  // Branches can each attach a different anchor to the same entry.
  const child = anchors.find(a => a.data.targetId === target && pivotTargetOf(sm, a) === a.id);
  return { anchor: child ?? records.find(a => a.data.targetId === target), pivot: child?.id ?? target };
 }
 const named = anchors.find(a => a.data.name === target);
 if (named) return { anchor: named, pivot: pivotTargetOf(sm, named) };

 const labelled = sm.getEntries().find(entry => sm.getLabel(entry.id) === target);
 if (!labelled) {
  // A name hidden by the list budget must not shadow an existing label.
  const hidden = records.findLast(a => a.onBranch && a.data.name === target)
   ?? records.findLast(a => a.data.name === target);
  return hidden ? { anchor: hidden, pivot: pivotTargetOf(sm, hidden) } : { pivot: null };
 }
 const anchor = records.find(a => a.id === labelled.id) ?? anchors.find(a => a.data.targetId === labelled.id);
 return { anchor, pivot: labelled.id };
}

export function findAnchor(sm: NavigationSession, target: string): AnchorRecord | undefined {
 const { anchor, pivot } = resolveAnchor(sm, target);
 // A raw entry ID or label can resolve to a pivot without an anchor.
 if (anchor || pivot !== null) return anchor;
 if (target !== "latest" && target !== "latest-compaction" && target !== "compaction") return undefined;

 const branch = sm.getBranch();
 for (let i = branch.length - 1; i >= 0; i--) {
  const entry = branch[i]!;
  const data = anchorFromEntry(entry);
  if (data && (target === "latest" || data.synthetic)) {
   return { id: entry.id, data, onBranch: true, timestamp: entry.timestamp };
  }
 }
 return undefined;
}

export function resolveAnchorTarget(sm: NavigationSession, target: string): string | null {
 return resolveAnchor(sm, target).pivot;
}

function messageText(content: unknown): string {
 if (typeof content === "string") return content;
 if (!Array.isArray(content)) return "";
 let text = "";
 for (const block of content) {
  if (isRecord(block) && block.type === "text" && typeof block.text === "string") text += block.text;
 }
 return text;
}

/**
 * Text Pi's navigateTree drops into an empty editor when landing on a user or
 * custom_message entry, so a pivot can clear exactly that and nothing else.
 */
export function getEditorInjectionFor(sm: NavigationSession, targetId: string): string {
 const entry = sm.getEntry(targetId);
 if (entry?.type === "message" && entry.message.role === "user") return messageText(entry.message.content);
 if (entry?.type === "custom_message") return messageText(entry.content);
 return "";
}

// ── Cross-session recall ────────────────────────────

function abortError(): Error {
 const error = new Error("The operation was aborted");
 error.name = "AbortError";
 return error;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
 if (signal?.aborted) throw abortError();
}

/**
 * Rewrite a leading home directory to "~" so a session synced from another
 * machine (/Users/me/proj vs /home/me/proj) matches the same project. Limited to
 * the current username so two local accounts never collapse together.
 */
function homeRelative(dir: string): string {
 const home = os.homedir();
 const user = path.basename(home);
 for (const prefix of new Set([home, `/Users/${user}`, `/home/${user}`])) {
  if (dir === prefix) return "~";
  if (dir.startsWith(prefix + "/") || dir.startsWith(prefix + path.sep)) return "~" + dir.slice(prefix.length);
 }
 return dir;
}

interface SessionFile {
 file: string;
 mtimeNs: bigint;
 size: number;
 stamp: string;
}

/**
 * Every session file under every project directory, newest first. Pi's cwd
 * directory encoding has changed across releases, so one project may own several
 * directories; the header cwd, not the directory name, decides the scope.
 */
async function listSessionFiles(sessionsDir: string, signal: AbortSignal | undefined): Promise<SessionFile[]> {
 const files: SessionFile[] = [];
 const dirs = await fs.promises.readdir(sessionsDir, { withFileTypes: true }).catch(() => []);
 for (const dir of dirs) {
  throwIfAborted(signal);
  if (!dir.isDirectory()) continue;
  const dirPath = path.join(sessionsDir, dir.name);
  const names = await fs.promises.readdir(dirPath).catch(() => []);
  for (const name of names) {
   if (!name.endsWith(".jsonl")) continue;
   const file = path.join(dirPath, name);
   const stat = await fs.promises.lstat(file, { bigint: true }).catch(() => null);
   if (stat?.isFile()) files.push({ file, mtimeNs: stat.mtimeNs, size: Number(stat.size), stamp: fileStamp(file, stat) });
  }
 }
 return files.sort((a, b) => Number(b.mtimeNs - a.mtimeNs));
}

/** Header cwd from a bounded read; undefined means unknown, never a guess. */
async function peekSessionCwd(file: string): Promise<string | undefined> {
 let handle: fs.promises.FileHandle | undefined;
 try {
  handle = await fs.promises.open(file, "r");
  const buffer = Buffer.alloc(HEADER_READ_BYTES);
  const { bytesRead } = await handle.read(buffer, 0, HEADER_READ_BYTES, 0);
  const chunk = buffer.subarray(0, bytesRead).toString("utf8");
  const newline = chunk.indexOf("\n");
  if (newline < 0) return undefined;
  const header: unknown = JSON.parse(chunk.slice(0, newline));
  return isRecord(header) && header.type === "session" && typeof header.cwd === "string" ? header.cwd : undefined;
 } catch {
  return undefined;
 } finally {
  await handle?.close().catch(() => undefined);
 }
}

interface SessionAnchor {
 id: string;
 data: AnchorState;
 timestamp: string;
 start: number;
 end: number;
}

interface CachedSession {
 cacheBytes: number;
 stamp: string;
 sessionId: string;
 cwd: string;
 /** Newest first. */
 anchors: SessionAnchor[] | Float64Array;
}

interface SessionAnchors extends CachedSession {
 anchors: SessionAnchor[];
}

const MAX_ANCHOR_CACHE_BYTES = 2 * 1024 * 1024;
let sessionAnchorCache = new Map<string, CachedSession>();

function emptySession(stamp: string): SessionAnchors {
 return { stamp, sessionId: "", cwd: "", anchors: [], cacheBytes: Infinity };
}

// Include the map entry, session object, stamp and array overhead even for packed offsets.
function sessionBytes(file: string, { stamp, sessionId, cwd }: CachedSession): number {
 return 512 + 2 * (file.length + stamp.length + sessionId.length + cwd.length);
}

// Pack whole sessions only: a partial list would silently change totals and offsets.
const ROW_WIDTH = 3; // sort time, start, end
function packSession(file: string, session: CachedSession): CachedSession {
 const { anchors } = session;
 if (anchors instanceof Float64Array) return session;
 const cacheBytes = sessionBytes(file, session) + anchors.length * ROW_WIDTH * Float64Array.BYTES_PER_ELEMENT;
 if (cacheBytes > MAX_ANCHOR_CACHE_BYTES) return session;
 const rows = new Float64Array(anchors.length * ROW_WIDTH);
 let i = 0;
 for (const anchor of anchors) {
  rows[i++] = timeValue(anchor.timestamp);
  rows[i++] = anchor.start;
  rows[i++] = anchor.end;
 }
 return { ...session, anchors: rows, cacheBytes };
}

function createSessionCache() {
 const entries = new Map<string, CachedSession>();
 let remaining = MAX_ANCHOR_CACHE_BYTES;
 let packed = false;
 function add(file: string, session: CachedSession) {
  if (!Number.isFinite(session.cacheBytes)) return;
  // On overflow, trade text across the whole cache for coverage of more files.
  if (!packed && session.cacheBytes > remaining) {
   packed = true;
   for (const [key, entry] of entries) {
    const smaller = packSession(key, entry);
    remaining += entry.cacheBytes - smaller.cacheBytes;
    entries.set(key, smaller);
   }
  }
  const cached = packed ? packSession(file, session) : session;
  if (cached.cacheBytes > remaining) return;
  entries.set(file, cached);
  remaining -= cached.cacheBytes;
 }
 return { entries, add };
}

// Header cwd per file, so sessions of other projects are not re-opened on every cwd-scoped recall.
const peekedCwdCache = new Map<string, { stamp: string; cwd: string | undefined }>();

// ── Session reader ─────────────────────────────────

// Only the header and possible anchor records need to fit in memory as whole lines.
/** Bytes read at a time; a chunk handed to scanSessionLines holds this many plus SCAN_OVERLAP_BYTES. */
export const READ_CHUNK_BYTES = 512 * 1024;
/** Byte forms of what may mark an anchor line. All ASCII, so a byte search finds exactly what a search on the decoded line would. */
const ANCHOR_KEY = Buffer.from('"anchor"');
// On Node, finding the prefix and checking the closing quote beats an eight-byte search.
const ANCHOR_PREFIX = ANCHOR_KEY.subarray(0, -1);
const ANCHOR_MARKERS = [`"${NAVIGATION_TOOL_NAME}"`, `"${LEGACY_CONTEXT_TOOL_NAME}"`, `"${ANCHOR_CUSTOM_TYPE}"`].map(marker => Buffer.from(marker));
const LONGEST_MARKER = Math.max(ANCHOR_KEY.length, ...ANCHOR_MARKERS.map(marker => marker.length));
/** A chunk handed to scanSessionLines must start at least this many bytes before the previous one ended. */
export const SCAN_OVERLAP_BYTES = LONGEST_MARKER - 1;

/** One line of a chunked read. */
export interface ScannedLine {
 start: number;
 /** Before the line ending; the last line of a file may have none. */
 end: number;
 /** Holds the anchor key and an anchor marker anywhere between its newlines, across chunk borders. */
 candidate: boolean;
 /** The line without its line ending; null for the last line of a file and for a line that began before the chunk being read, so the caller reads it back by position. */
 bytes: Buffer | null;
}

/**
 * Call `onLine` for the first line of a file and for every line that may hold
 * an anchor, in file order, ending with a last line that has no line ending.
 * Such a line holds the anchor key and an anchor marker anywhere between its
 * line endings, even when either is cut by a chunk border: after the first, a
 * chunk must start at least SCAN_OVERLAP_BYTES before the previous one ended,
 * so the next chunk sees such a marker whole. A line is reported once its
 * line ending has arrived. Its bytes come along only while they still lie in
 * the chunk being read, and are valid only until `onLine` returns: the last
 * line of a file and a line that began before the chunk being read come
 * without bytes, for the caller to read back by position. `onLine` returning
 * false stops the scan.
 */
export async function scanSessionLines(chunks: AsyncIterable<{ start: number; bytes: Buffer }>, onLine: (line: ScannedLine) => boolean | void | Promise<boolean | void>): Promise<void> {
 let lineStart = 0;
 let end = 0;
 let key = false;
 let marker = false;
 for await (const { start, bytes } of chunks) {
  end = start + bytes.length;
  let from = Math.max(0, lineStart - start);
  const next = (needle: number) => {
   const pos = bytes.indexOf(needle, from);
   return pos < 0 ? bytes.length : pos;
  };
  // Track both endings so an LF-only file isn't searched for CR again on every line.
  let lf = next(10);
  let cr = next(13);
  let keyAt = bytes.indexOf(ANCHOR_PREFIX, from);
  while (from < bytes.length) {
   const close = Math.min(lf, cr);
   const pending = close === bytes.length;
   while (keyAt >= 0 && keyAt < close) {
    if (bytes[keyAt + ANCHOR_PREFIX.length] === 34) key = true;
    keyAt = bytes.indexOf(ANCHOR_PREFIX, keyAt + ANCHOR_PREFIX.length);
   }
   // Only an unfinished line can acquire its key in a later chunk.
   if (!marker && (key || pending)) {
    const part = bytes.subarray(from, close);
    marker = ANCHOR_MARKERS.some(needle => part.includes(needle));
   }
   if (pending) break;
   const candidate = key && marker;
   if (lineStart === 0 || candidate) {
    const line = lineStart < start ? null : bytes.subarray(from, close);
    if (await onLine({ start: lineStart, end: start + close, candidate, bytes: line }) === false) return;
   }
   from = close + 1;
   lineStart = start + from;
   key = false;
   marker = false;
   if (lf === close) lf = next(10);
   if (cr === close) cr = next(13);
  }
 }
 if (end > lineStart && (lineStart === 0 || (key && marker))) {
  await onLine({ start: lineStart, end, candidate: key && marker, bytes: null });
 }
}

function openFile(file: string): Promise<number> {
 return new Promise((resolve, reject) => {
  fs.open(file, "r", (error, fd) => (error ? reject(error) : resolve(fd)));
 });
}

function readAt(fd: number, buffer: Buffer, offset: number, length: number, position: number): Promise<number> {
 return new Promise((resolve, reject) => {
  fs.read(fd, buffer, offset, length, position, (error, bytesRead) => (error ? reject(error) : resolve(bytesRead)));
 });
}

async function readBack(fd: number, start: number, end: number, signal: AbortSignal | undefined): Promise<Buffer | undefined> {
 const bytes = Buffer.allocUnsafe(end - start);
 let read = 0;
 while (read < bytes.length) {
  const count = await readAt(fd, bytes, read, bytes.length - read, start + read);
  throwIfAborted(signal);
  if (count === 0) return undefined;
  read += count;
 }
 return bytes;
}

/** Only a complete scan can establish that no other anchor lines exist. */
async function scanSessionFile(fd: number, window: Buffer, size: number, result: SessionAnchors, record: (start: number, end: number) => void, signal: AbortSignal | undefined): Promise<boolean> {
 const overlap = SCAN_OVERLAP_BYTES;
 let position = 0;
 async function* chunks(): AsyncGenerator<{ start: number; bytes: Buffer }> {
  let kept = 0;
  for (;;) {
   throwIfAborted(signal);
   const bytesRead = await readAt(fd, window, kept, READ_CHUNK_BYTES, position);
   if (bytesRead === 0) return;
   yield { start: position - kept, bytes: window.subarray(0, kept + bytesRead) };
   const filled = kept + bytesRead;
   kept = Math.min(filled, overlap);
   window.copy(window, 0, filled - kept, filled);
   position += bytesRead;
   if (position === size) return;
  }
 }
 let complete = true;
 await scanSessionLines(chunks(), async line => {
  throwIfAborted(signal);
  const bytes = line.bytes ?? await readBack(fd, line.start, line.end, signal);
  throwIfAborted(signal);
  if (bytes && acceptLine(result, bytes, line.start, line.end)) record(line.start, line.end);
  else if (!bytes || line.start === 0) {
   complete = false;
   return false;
  }
 });
 throwIfAborted(signal);
 return complete && position === size;
}

function acceptLine(result: SessionAnchors, bytes: Buffer, start: number, end: number): boolean {
 let entry: unknown;
 try {
  entry = JSON.parse(bytes.toString("utf8"));
 } catch {
  return false;
 }
 if (start === 0) {
  if (!isRecord(entry) || entry.type !== "session") return false;
  if (typeof entry.id === "string") result.sessionId = entry.id;
  if (typeof entry.cwd === "string") result.cwd = entry.cwd;
  return true;
 }
 const data = anchorFromEntry(entry);
 if (!data || !isRecord(entry) || typeof entry.id !== "string") return false;
 result.anchors.push({ id: entry.id, data, timestamp: typeof entry.timestamp === "string" ? entry.timestamp : "", start, end });
 return true;
}

async function readIndexed(fd: number, size: number, ranges: LineRange[], result: SessionAnchors, signal: AbortSignal | undefined): Promise<boolean> {
 for (const [start, end] of ranges) {
  throwIfAborted(signal);
  if (end > size) return false;
  const from = Math.max(0, start - 1);
  const bytes = await readBack(fd, from, Math.min(size, end + 1), signal);
  throwIfAborted(signal);
  if (!bytes) return false;
  // An offset must name a whole JSONL entry, never a nested object in another message.
  if (start && bytes[0] !== 10 && bytes[0] !== 13) return false;
  if (end < size && bytes[end - from] !== 10 && bytes[end - from] !== 13) return false;
  if (!acceptLine(result, bytes.subarray(start - from, end - from), start, end)) return false;
 }
 return true;
}

type AnchorIndex = Awaited<ReturnType<typeof openAnchorIndex>>;

async function loadSessionAnchors(session: SessionFile, index: AnchorIndex, scanBuffer: () => Buffer, signal: AbortSignal | undefined): Promise<SessionAnchors> {
 throwIfAborted(signal);
 const { file, stamp, size } = session;
 const finish = (result: SessionAnchors, complete = true) => {
  result.anchors.reverse();
  if (complete) {
   // Allow two bytes per code unit plus space for each record, even on single-byte VMs.
   result.cacheBytes = sessionBytes(file, result);
   for (const { id, data, timestamp } of result.anchors) {
    result.cacheBytes += 256 + 2 * (id.length + timestamp.length + data.name.length + data.summary.length + data.targetId.length);
   }
  }
  return result;
 };
 const ranges = index.get(stamp);
 if (ranges?.length === 0) return finish(emptySession(stamp));

 const fd = await openFile(file);
 try {
  const matches = () => fileStamp(file, fs.fstatSync(fd, { bigint: true })) === stamp;
  const stable = matches();
  if (stable && ranges) {
   const hit = emptySession(stamp);
   const valid = await readIndexed(fd, size, ranges, hit, signal).catch(() => false);
   throwIfAborted(signal);
   if (valid && matches()) return finish(hit);
  }

  const result = emptySession(stamp);
  const scan = index.beginScan(stamp);
  const complete = await scanSessionFile(fd, scanBuffer(), size, result, scan.add, signal);
  if (!complete || !stable || !matches()) return finish(result, false);
  scan.commit();
  return finish(result);
 } finally {
  fs.closeSync(fd);
 }
}

function timeValue(timestamp: string): number {
 const value = Date.parse(timestamp);
 return Number.isFinite(value) ? value : 0;
}

interface RankedAnchor {
 session: SessionFile & { sessionId: string; cwd: string };
 time: number;
 start: number;
 end: number;
 anchor?: SessionAnchor;
}

async function readSelected({ file, stamp, size }: SessionFile, selected: RankedAnchor[], signal: AbortSignal | undefined): Promise<boolean> {
 let fd: number | undefined;
 try {
  fd = await openFile(file);
  if (fileStamp(file, fs.fstatSync(fd, { bigint: true })) !== stamp) return false;
  const result = emptySession(stamp);
  const ranges = selected.map(({ start, end }): LineRange => [start, end]);
  if (!await readIndexed(fd, size, ranges, result, signal)) return false;
  // The path may have been replaced while the old descriptor was still open.
  if (fileStamp(file, await fs.promises.lstat(file, { bigint: true })) !== stamp) return false;
  for (const [i, hit] of selected.entries()) {
   const anchor = result.anchors[i];
   if (!anchor || timeValue(anchor.timestamp) !== hit.time) return false;
   hit.anchor = anchor;
  }
  return true;
 } catch {
  throwIfAborted(signal);
  return false;
 } finally {
  if (fd !== undefined) fs.closeSync(fd);
 }
}

type RecallOptions = AnchorRecallQuery & { sessionsDir: string; cwd: string; excludeFile?: string };

/**
 * Search anchors across stored sessions. Only runs when called: no watcher, no
 * timer, no provider or database work. `cwd` scope (default) matches the
 * header cwd home-portably; sessions with an unknown cwd never match it.
 */
export async function recallAnchors(options: RecallOptions): Promise<AnchorRecallPage> {
 return recall(options, !options.keyword);
}

async function recall(options: RecallOptions, usePacked: boolean): Promise<AnchorRecallPage> {
 const { signal } = options;
 throwIfAborted(signal);
 const scope = options.scope ?? "cwd";
 const wantCwd = homeRelative(options.cwd);
 const files = await listSessionFiles(options.sessionsDir, signal);
 const exclude = options.excludeFile && path.resolve(options.excludeFile);
 const nextCache = createSessionCache();
 const hits: RankedAnchor[] = [];
 let index: AnchorIndex | undefined;
 // Scans are sequential within a recall, but concurrent recalls need separate buffers.
 let buffer: Buffer | undefined;
 const scanBuffer = () => buffer ??= Buffer.alloc(SCAN_OVERLAP_BYTES + READ_CHUNK_BYTES);

 for (const session of files) {
  throwIfAborted(signal);
  if (exclude && path.resolve(session.file) === exclude) continue;
  if (scope === "cwd") {
   let peek = peekedCwdCache.get(session.file);
   if (peek?.stamp !== session.stamp) {
    peek = { stamp: session.stamp, cwd: await peekSessionCwd(session.file) };
    peekedCwdCache.set(session.file, peek);
   }
   if (peek.cwd !== undefined && homeRelative(peek.cwd) !== wantCwd) continue;
  }
  let loaded = sessionAnchorCache.get(session.file);
  if (loaded?.stamp !== session.stamp || (!usePacked && loaded.anchors instanceof Float64Array)) {
   index ??= await openAnchorIndex(files);
   try {
    loaded = await loadSessionAnchors(session, index, scanBuffer, signal);
   } catch {
    throwIfAborted(signal);
    // An unreadable file isn't known to be anchor-free. Retry on the next recall.
    continue;
   }
  }
  if (scope === "cwd" && (!loaded.cwd || homeRelative(loaded.cwd) !== wantCwd)) continue;
  nextCache.add(session.file, loaded);
  const source = { ...session, sessionId: loaded.sessionId, cwd: loaded.cwd };
  const { anchors } = loaded;
  if (anchors instanceof Float64Array) {
   for (let i = 0; i < anchors.length; i += ROW_WIDTH) {
    hits.push({ session: source, time: anchors[i]!, start: anchors[i + 1]!, end: anchors[i + 2]! });
   }
  } else {
   for (const anchor of anchors) {
    if (!matchesKeyword(anchor.data, options.keyword)) continue;
    hits.push({ session: source, time: timeValue(anchor.timestamp), start: anchor.start, end: anchor.end, anchor });
   }
  }
 }

 throwIfAborted(signal);
 await index?.save();
 throwIfAborted(signal);
 // Stable: files are newest first and each file's anchors newest first.
 hits.sort((a, b) => b.time - a.time);
 const selected = page(hits, options, RECALL_DEFAULT_LIMIT);
 const pending = selected.anchors.filter(hit => !hit.anchor);
 for (const [session, group] of Map.groupBy(pending, hit => hit.session)) {
  const valid = await readSelected(session, group, signal);
  throwIfAborted(signal);
  // A stale range can change ranking and totals. Rediscover and load full records once.
  if (!valid) return recall(options, false);
 }
 const anchors = selected.anchors.map(({ session, anchor }) => {
  const { id, data, timestamp } = anchor!;
  return { id, data, timestamp, onBranch: false, sessionId: session.sessionId, sessionFile: session.file, cwd: session.cwd };
 });

 const onDisk = new Set(files.map(session => session.file));
 sessionAnchorCache = nextCache.entries;
 for (const file of peekedCwdCache.keys()) {
  if (!onDisk.has(file) && file.startsWith(options.sessionsDir + path.sep)) peekedCwdCache.delete(file);
 }

 return { ...selected, anchors };
}
