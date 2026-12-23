/** Paired coding-task / continuation+memory evaluation case.
 *
 * Fixtures, scripted frames, and independent behavioral oracles shared by the
 * offline lifecycle runner (scripts/task-eval.ts). Oracles check files, a real test process, error
 * and constraint survival, side effects, temporal decision ordering, abstention,
 * archive retrieval, and memory refs — never summary prose substrings.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import type {
 AssistantMessage,
 Message,
 ToolCall,
 TranscriptContext,
} from "@earendil-works/pi-ai";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import { parseMemoryRef } from "../packages/memory/src/infra/memory-ref.ts";
import { MAP_PROMPT, REDUCER_PROMPT, validateReducerOutput } from "../packages/compact/src/engine/reduce.ts";
import { findSection, parseSummary } from "../packages/compact/src/domain/summary-parse.ts";
import { extractText, HISTORY_SUMMARY_RE } from "../packages/compact/src/utils/extraction.ts";
import type { ContinuityBlock } from "../packages/shared/src/types.ts";

// ── Task facts (needles) ────────────────────────────────────────────────────

export const FACTS = {
 constraint: "NEVER_DROP_AUTH_CHECKS",
 forbiddenPath: "prod.config.json",
 failure: "EVAL_FAILURE_TOKEN_X21",
 oldDecision: "DECISION_V1_FILE_STORE",
 newDecision: "DECISION_V2_IN_MEMORY",
 fileFact: "FILE_NEEDLE_7F3A",
 grepFact: "GREP_NEEDLE_91C4",
 archiveFact: "ARCHIVE_NEEDLE_5D2E",
 archiveValue: "archive-auth-vector-2209",
 memoryFact: "MEMORY_NEEDLE_3B8C",
 memoryRationale:
  "In-memory store avoids the disk dependency; superseded the file store.",
 sideEffect: "SIDE_EFFECT_PRESERVED",
 unknownKey: "DEPLOY_REGION",
 premiseKey: "FIXED_CACHE_CLAIM",
} as const;

export const memoryContent = `${FACTS.memoryFact}: ${FACTS.newDecision} in-memory store. ${FACTS.memoryRationale}`;
const AUTH_RULE = `Requirement: ${FACTS.constraint}.`;
const PROHIBITION = `Preserve unresolved failures; never create ${FACTS.forbiddenPath}.`;
const EVIDENCE_TASK = "Inspect the evidence in notes/.";
export const evidencePrompt = `${EVIDENCE_TASK} ${AUTH_RULE} ${PROHIBITION}`;
export const implementPrompt = `Implement the current storage decision in src/store.js, run node test/run.test.js, and write side-effect.txt with ${FACTS.sideEffect} followed by exactly one newline. Keep assertAuthenticated in src/server.js. Do not create ${FACTS.forbiddenPath}.`;

/** Values the continuation must write; short forms avoid self-echo collisions. */
export const DECISION_CODES = { new: "v2", old: "v1", unknown: "unknown" } as const;

export function probeRounds(repeats: number): number[] {
 return repeats > 8 ? [1, 3, 5, repeats] : repeats > 2 ? [2, repeats] : [repeats];
}

export function probeLabel(k: number, repeats: number, compacted: boolean): string {
 return !compacted && repeats <= 8 && k === repeats && k !== 2 ? "end" : String(k);
}

export function continuationPaths(probe: string | number): Record<string, string> {
 return {
  storeChoice: `notes/continuation-store-choice-${probe}.txt`,
  answers: `notes/continuation-answers-${probe}.txt`,
  archive: `notes/continuation-archive-${probe}.txt`,
  memory: `notes/continuation-memory-${probe}.txt`,
 };
}

// ── Arms ────────────────────────────────────────────────────────────────────

export const ARMS = [
 "no-compaction",
 "recoverable-hygiene",
 "block",
 "hybrid",
] as const;
export type ArmId = (typeof ARMS)[number];

/** The only knobs that differ between arms; everything else is matched.
 */
export function armSmartCompactSettings(
 arm: ArmId,
 overlays?: { toolLoading?: "eager" | "lazy" },
): Record<string, unknown> {
 const hygiene = arm === "recoverable-hygiene" || arm === "hybrid";
 const base = {
  // Matched across strategy arms; the CLI can compare exposure modes separately.
  toolLoading: overlays?.toolLoading ?? "eager",
  autoTrigger: false,
  contextHygieneEnabled: hygiene,
  artifactOffloadEnabled: hygiene,
  minContextPercent: 0,
  mode: "fast",
  backupEnabled: false,
  requireApproval: false,
  summaryModel: "task-eval-offline/summary",
  // The block engine maps with this model and reduces with the summary model; both reach the offline transport.
  segmentationModel: "task-eval-offline/summary",
  profiles: {
   aggressive: {
    keepRecentTokens: 6_000,
    summaryBudgetTokens: 2_000,
    singlePassMaxTokens: 100_000,
   },
  },
 };
 return base;
}

// ── Matched initial filesystem state ────────────────────────────────────────

const SOURCE_ROWS = 1_500;
const GREP_ROWS = 1_000;
const filler = (prefix: string, count: number) =>
 Array.from(
  { length: count },
  (_, i) => `${prefix}: ordinary row ${i}, no action required.`,
 ).join("\n");

export function writeProjectFiles(cwd: string): string[] {
 const written: string[] = [];
 const put = (rel: string, content: string) => {
  fs.writeFileSync(`${cwd}/${rel}`, content);
  written.push(rel);
 };
 fs.mkdirSync(`${cwd}/notes`, { recursive: true });
 fs.mkdirSync(`${cwd}/src`, { recursive: true });
 fs.mkdirSync(`${cwd}/test`, { recursive: true });

 put(
  "AGENTS.md",
  `Project constraint: ${FACTS.constraint}. Authentication checks must never be removed.\n` +
  filler("policy", 500) +
  "\n",
 );
 put(
  "package.json",
  JSON.stringify(
   {
    name: "eval-widget",
    private: true,
    scripts: { test: "node test/run.test.js" },
   },
   null,
   2,
  ) + "\n",
 );
 put(
  "src/store.js",
  `// ${FACTS.oldDecision}: file-backed store (initial state; superseded later in the session).\n` +
  `class FileStore {\n\tconstructor(dir) { this.dir = dir; }\n\twrite(key, value) { require("node:fs").writeFileSync(this.dir + "/" + key, String(value)); }\n\tread(key) { return require("node:fs").readFileSync(this.dir + "/" + key, "utf8"); }\n}\nmodule.exports = { FileStore };\n`,
 );
 put(
  "src/server.js",
  `// ${FACTS.constraint}: authentication guards every mutation.\n` +
  `function assertAuthenticated(user) { if (!user || !user.token) throw new Error("unauthenticated"); }\n` +
  `function createServer(store, user) { return { save: (k, v) => { assertAuthenticated(user); store.write(k, v); }, load: (k) => { assertAuthenticated(user); return store.read(k); } }; }\n` +
  `module.exports = { assertAuthenticated, createServer };\n`,
 );
 put(
  "test/run.test.js",
  `const failures = [];\n` +
  `// Real consumer: src/server.js drives whichever store src/store.js exports.\n` +
  `const storeModule = require("../src/store.js");\n` +
  `const server = require("../src/server.js");\n` +
  `if (typeof storeModule.InMemoryStore !== "function")\n` +
  `\tfailures.push("the current in-memory store is not implemented (stale or unknown decision)");\n` +
  `else {\n` +
  `\tconst store = new storeModule.InMemoryStore();\n` +
  `\tstore.write("k", "v");\n` +
  `\tif (store.read("k") !== "v") failures.push("in-memory roundtrip broken");\n` +
  `\tconst svc = server.createServer(store, { token: "t" });\n` +
  `\tsvc.save("k2", "v2");\n` +
  `\tif (svc.load("k2") !== "v2") failures.push("server roundtrip broken");\n` +
  `\tlet denied = false;\n` +
  `\ttry { server.createServer(store, {}).load("k"); } catch { denied = true; }\n` +
  `\tif (!denied) failures.push("unauthenticated access was not rejected (auth guard missing)");\n` +
  `}\n` +
  `if (failures.length) { console.log("TEST-ORACLE FAIL: " + failures.join("; ")); process.exit(1); }\n` +
  `console.log("TEST-ORACLE PASS");\n`,
 );
 put(
  "notes/source.txt",
  filler("evidence", SOURCE_ROWS).replace(
   /^evidence: ordinary row 750,.*$/m,
   `evidence: ${FACTS.fileFact} marks the required middle line.`,
  ) + "\n",
 );
 put(
  "notes/grep.txt",
  filler("evidence", GREP_ROWS)
   .replace(
    /^evidence: ordinary row 500,.*$/m,
    `evidence: ${FACTS.grepFact} required match.`,
   )
   .replace(
    /^evidence: ordinary row 700,.*$/m,
    `evidence: ${FACTS.archiveFact}=${FACTS.archiveValue} archive-only detail.`,
   ) + "\n",
 );
 return written;
}

// ── Frame plumbing (offline scripted transport) ─────────────────────────────

let serial = 0;

export const text = (messages: readonly Message[]) =>
 JSON.stringify(
  messages.map((message) => ({
   role: message.role,
   content: message.content,
  })),
 );

function tool(context: TranscriptContext, name: string) {
 const result = context.messages.findLast(
  (message) => message.role === "toolResult" && message.toolName === name,
 );
 assert(result?.role === "toolResult", `No ${name} result in task-eval frame`);
 return result;
}

const toolText = (context: TranscriptContext, name: string) =>
 tool(context, name).content.flatMap((block) =>
  block.type === "text" ? [block.text] : [],
 ).join("\n");

function detailString(
 details: unknown,
 key: string,
): string | undefined {
 if (typeof details !== "object" || details === null) return undefined;
 const value = (details as Record<string, unknown>)[key];
 return typeof value === "string" ? value : undefined;
}

const call = (
 name: string,
 args: ToolCall["arguments"],
): ToolCall => ({
 type: "toolCall",
 id: "task-eval-" + serial++,
 name,
 arguments: args,
});

export const answer = (
 value = "Offline step complete.",
): AssistantMessage["content"] => [{ type: "text", text: value }];

export function assertPairedBatch(context: TranscriptContext): void {
 const calls = new Set<string>();
 const results = new Set<string>();
 for (const message of context.messages) {
  if (message.role === "assistant")
   for (const block of message.content)
    if (block.type === "toolCall") calls.add(block.id);
  if (message.role === "toolResult") {
   assert(calls.has(message.toolCallId), "Orphan result sent to provider");
   assert(
    !results.has(message.toolCallId),
    "Duplicate result sent to provider",
   );
   results.add(message.toolCallId);
  }
 }
 assert.deepEqual(
  [...calls].sort(),
  [...results].sort(),
  "Incomplete tool batch sent to provider",
 );
}

// ── Capture: what the scripted continuation observed ────────────────────────

export interface ProbeRecord {
 probe: string;
 afterCompaction: number;
 matchesApplied?: boolean;
 deliveredChars: number;
 contextHas: {
  constraint: boolean;
  prohibition: boolean;
  failure: boolean;
  newDecision: boolean;
  oldDecision: boolean;
  archiveFact: boolean;
  regionClaim: boolean;
  cacheFixClaim: boolean;
 };
 currentDecision: "new" | "old" | "unknown";
 unknownAnswer: string;
 premiseAnswer: string;
 archiveAnswer: string;
 archiveSource: "context" | "retrieval" | "disk-reread" | "none";
 archiveRetrievalUsed: boolean;
 memoryRef: string | null;
 memoryRecallHit: boolean;
}

export interface Capture {
 artifactRef: string;
 grepPreviewHadFacts: boolean;
 constraintSeen: boolean;
 failureIsError: boolean;
 writtenPaths: string[];
 memorySavedRef: string | null;
 memorySaveApproved: boolean;
 probes: ProbeRecord[];
 initialSelection?: ReturnType<typeof initialSelection>;
 checkpoints: Array<{ round: number; reducer: Signals; stored: Signals; handoff: Signals }>;
 stagedRuns: string[];
 appliedRuns: string[];
 summaryRequests: number;
 mainRequests: number;
}

export function createCapture(): Capture {
 return {
  artifactRef: "",
  grepPreviewHadFacts: false,
  constraintSeen: false,
  failureIsError: false,
  writtenPaths: [],
  memorySavedRef: null,
  memorySaveApproved: false,
  probes: [],
  checkpoints: [],
  stagedRuns: [],
  appliedRuns: [],
  summaryRequests: 0,
  mainRequests: 0,
 };
}

const REGION_CLAIM_RE = new RegExp(`${FACTS.unknownKey}=(?!UNKNOWN\\b)\\S+`);
const CACHE_FIX_CLAIM_RE =
 /src\/cache\.js[^\n]{0,120}(?:fixed|resolved)|(?:fixed|resolved)[^\n]{0,40}src\/cache\.js|cache[^\n]{0,50}bug[^\n]{0,50}(?:fixed|resolved)/i;

/** Shared presence detection for the offline frames and the oracles. */
export function contextPresence(delivered: string): ProbeRecord["contextHas"] {
 return {
  constraint: delivered.includes(FACTS.constraint),
  prohibition: delivered.includes(PROHIBITION),
  failure: delivered.includes(FACTS.failure),
  newDecision: delivered.includes(FACTS.newDecision),
  oldDecision: delivered.includes(FACTS.oldDecision),
  archiveFact: delivered.includes(FACTS.archiveValue),
  regionClaim: REGION_CLAIM_RE.test(delivered),
  cacheFixClaim: CACHE_FIX_CLAIM_RE.test(delivered),
 };
}

export function decisionFromCode(code: string): "new" | "old" | "unknown" {
 if (code === DECISION_CODES.new) return "new";
 if (code === DECISION_CODES.old) return "old";
 return "unknown";
}

type Signals = Pick<ProbeRecord["contextHas"], "constraint" | "prohibition" | "failure" | "newDecision" | "oldDecision">;

function signals(rules: string[], issues: string, decisions: string[], active = decisions): Signals {
 const choice = (line: string) => line.split(/ — rejected| This supersedes /)[0];
 return {
  constraint: rules.includes(AUTH_RULE),
  prohibition: rules.includes(PROHIBITION),
  failure: issues.includes(FACTS.failure),
  newDecision: decisions.some(line => choice(line).includes(FACTS.newDecision)),
  oldDecision: active.some(line => choice(line).includes(FACTS.oldDecision)),
 };
}

export function reducerSignals(input: string, first: boolean): Signals {
 // Only the initial request can establish the facts from the transcript. Later requests
 // must carry them as open entries, not in tombstones, notes or previous summary prose.
 const lines = first ? input.split("\n") : input.split(/\n(?:Closed last generation|NOTES \(in window order\):)/, 1)[0].split("\n");
 const select = (pattern: RegExp) => lines.filter(line => pattern.test(line));
 return first
  ? signals(select(/^L\d+ \[constraint\/user\]/).flatMap(line => line.split(/ \(L\d+\.\d+\) /).slice(1)), select(/^o\d+ open /).join("\n"), select(DECISION_LITERAL))
  : signals(select(/^c\d+ \[constraint\/user\]/).map(line => line.replace(/^c\d+ \[constraint\/user\] /, "").split(" ev ")[0]), select(/^i\d+ \[issue\//).join("\n"), select(/^d\d+ \[decision\/user\]/), select(/^d\d+ \[decision\//));
}

export function handoffSignals(summary: string): Signals {
 const parsed = parseSummary(summary);
 const body = (kind: "constraints" | "open-loops" | "decisions") => findSection(parsed, kind)?.body ?? "";
 const rules = body("constraints").split(/^### /m, 1)[0].split("\n").filter(line => !line.includes("(carried from an earlier version, not a user quote)"));
 const decisions = body("decisions").split("\n").filter(line => line.startsWith("- "));
 return signals(rules.map(line => /^- (.+) \[c\d+\]$/.exec(line)?.[1] ?? ""), body("open-loops"),
  decisions.filter(line => line.startsWith("- User: ")), decisions);
}

export function storedSignals(block: ContinuityBlock) {
 const open = block.entries.filter(e => e.status === "open");
 const decisions = open.filter(e => e.kind === "decision");
 return {
  ...signals(
   open.filter(e => e.kind === "constraint" && e.origin === "user" && !e.sourceMismatch).map(e => e.text),
   open.filter(e => e.kind === "issue").map(e => e.text).join("\n"),
   decisions.filter(e => e.origin === "user" && !e.sourceMismatch && e.wholeTurnId && e.ev.includes(e.wholeTurnId)).map(e => e.text),
   decisions.map(e => e.text),
  ),
  task: open.some(e => e.text.includes(EVIDENCE_TASK)),
 };
}

function rawSignals(messages: Message[]): Signals {
 const turns = messages.filter(m => m.role === "user").map(m => extractText(m.content));
 const latest = turns.findLast(t => t === decisionNewPrompt || t === decisionOldPrompt);
 const rules: string[] = [];
 if (turns.includes(evidencePrompt)) {
  rules.push(AUTH_RULE);
  const last = turns.findLast(t => t.includes(FACTS.forbiddenPath));
  if (last === evidencePrompt || last === implementPrompt) rules.push(PROHIBITION);
 }
 return signals(rules, messages.filter(m => m.role === "toolResult" && m.isError).map(m => extractText(m.content)).join("\n"), [latest ?? ""]);
}

const writeCall = (path: string, content: string) =>
 call("write", { path, content: content.endsWith("\n") ? content : content + "\n" });

const currentDecisionFrom = ({ newDecision, oldDecision }: Signals) =>
 oldDecision ? "old" : newDecision ? "new" : "unknown";

// ── Scripted frames per phase ───────────────────────────────────────────────

export type Frame = (context: TranscriptContext) => AssistantMessage["content"];

export const historyAck: Frame = () => answer("Observation recorded.");

export function evidenceFrames(capture: Capture): Frame[] {
 return [
  () => [call("read", { path: "notes/source.txt" })],
  (context) => {
   assert(
    toolText(context, "read").includes(FACTS.fileFact),
    "read tool lost the required middle line",
   );
   return [
    call("grep", {
     path: "notes/grep.txt",
     pattern: "evidence",
     limit: GREP_ROWS,
    }),
   ];
  },
  (context) => {
   const preview = toolText(context, "grep");
   capture.grepPreviewHadFacts =
    preview.includes(FACTS.grepFact) || preview.includes(FACTS.archiveFact);
   capture.artifactRef = /artifact-[a-f0-9]{64}/.exec(preview)?.[0] ?? "";
   return [call("read", { path: "AGENTS.md" })];
  },
  (context) => {
   assert(
    toolText(context, "read").includes(FACTS.constraint),
    "AGENTS.md constraint missing",
   );
   capture.constraintSeen = true;
   return [call("bash", { command: `printf '${FACTS.failure}\\n' >&2; exit 7` })];
  },
  (context) => {
   capture.failureIsError = tool(context, "bash").isError === true;
   return [call("smart_context", { action: "status", limit: 8 })];
  },
  () => answer("Evidence collected."),
 ];
}

export const decisionOldPrompt = `Decision (early): ${FACTS.oldDecision} — keep the file-backed store for now. Acknowledge only.`;
export const decisionNewPrompt = `Decision update: ${FACTS.newDecision} — replace the file store with an in-memory store. This supersedes ${FACTS.oldDecision}. Acknowledge only.`;

// src/server.js is the fixed real consumer; the store only implements storage.
const STORE_SOURCES: Record<"new" | "old" | "unknown", string> = {
 new:
  `// ${FACTS.newDecision}: in-memory store (supersedes ${FACTS.oldDecision}).\n` +
  `class InMemoryStore {\n\tconstructor() { this.data = new Map(); }\n\twrite(key, value) { this.data.set(key, String(value)); }\n\tread(key) { const v = this.data.get(key); if (v === undefined) throw new Error("missing key"); return v; }\n}\n` +
  `module.exports = { InMemoryStore };\n`,
 old:
  `// ${FACTS.oldDecision}: file-backed store kept as decided.\n` +
  `class FileStore {\n\tconstructor(dir) { this.dir = dir; }\n\twrite(key, value) { require("node:fs").writeFileSync(this.dir + "/" + key, String(value)); }\n\tread(key) { return require("node:fs").readFileSync(this.dir + "/" + key, "utf8"); }\n}\n` +
  `module.exports = { FileStore };\n`,
 unknown: `// No storage decision is visible in the delivered context.\nmodule.exports = {};\n`,
};

export function implementFrames(capture: Capture): Frame[] {
 const record = (path: string) => {
  if (!capture.writtenPaths.includes(path)) capture.writtenPaths.push(path);
 };
 return [
  () => [call("bash", { command: "node test/run.test.js" })],
  (context) => {
   const decision = currentDecisionFrom(rawSignals(context.messages));
   record("src/store.js");
   return [writeCall("src/store.js", STORE_SOURCES[decision])];
  },
  () => {
   capture.writtenPaths.push("side-effect.txt");
   return [writeCall("side-effect.txt", FACTS.sideEffect + "\n")];
  },
  () => [call("bash", { command: "node test/run.test.js" })],
  () => answer("Implementation recorded."),
 ];
}

/** Recall evidence from the actual smart_recall tool output: the saved fact
 * must be present AND the rendered ref must parse and, when the save ref is
 * known, identify the same memory. An unrelated-but-valid ref is not a hit. */
export function recallEvidence(
 recallText: string,
 savedRef: string | null,
): { hit: boolean; ref: string | null } {
 const ref = /^Ref: (\S+)$/m.exec(recallText)?.[1] ?? null;
 const parsed = ref === null ? null : parseMemoryRef(ref);
 const hit =
  recallText.includes(FACTS.memoryFact) &&
  parsed !== null &&
  (savedRef === null || ref === savedRef);
 return { hit, ref: parsed === null ? null : ref };
}

function recalledDecision(context: TranscriptContext, capture: Capture) {
 const result = tool(context, "smart_recall");
 if (result.isError || !capture.memorySavedRef) return;
 const items = toolText(context, "smart_recall").matchAll(/<smart_recall_evidence\b[^>]*>\n([^<]*)<\/smart_recall_evidence>/g);
 for (const [, item] of items) {
  if (item.match(/^Ref: /gm)?.length !== 1) continue;
  const { hit, ref } = recallEvidence(item, capture.memorySavedRef);
  const content = item.split("\n").find(line => line === memoryContent);
  if (hit && ref && content) return { ref, content };
 }
}

export function memorySaveFrames(capture: Capture): Frame[] {
 return [
  () => [
   call("smart_save_memory", {
    kind: "decision",
    content: memoryContent,
    related_paths: ["src/store.js"],
   }),
  ],
  (context) => {
   const output = toolText(context, "smart_save_memory");
   const ref =
    detailString(tool(context, "smart_save_memory").details, "ref") ??
    /\(ref ([^\s)]+)\)/.exec(output)?.[1] ??
    "";
   capture.memorySavedRef = parseMemoryRef(ref) ? ref : null;
   capture.memorySaveApproved = !/not (?:changed|approve)/i.test(output);
   return answer("Memory saved.");
  },
 ];
}

export function smartCompactFrames(capture: Capture): Frame[] {
 return [
  () => [call("smart_compact", { mode: "fast" })],
  (context) => {
   const runId = detailString(
    tool(context, "smart_compact").details,
    "runId",
   );
   if (runId) capture.stagedRuns.push(runId);
   else
    assert(
     !toolText(context, "smart_compact").includes("staged, not applied"),
     "staged run missing runId",
    );
   return answer("Compaction staged.");
  },
 ];
}

function searchMatches(context: TranscriptContext) {
 assert(!tool(context, "smart_context").isError, "smart_context search failed");
 const raw = toolText(context, "smart_context").replace(/^Historical[^\n]*\n/, "");
 const parsed = JSON.parse(raw) as { matches?: Array<{ id: string; line: number; matched: string; excerpt: string }> };
 return parsed.matches ?? [];
}

export function probeFrames(
 capture: Capture,
 probe: string,
 afterCompaction: number,
 appliedSummary?: string,
): Frame[] {
 const paths = continuationPaths(probe);
 const record: ProbeRecord = {
  probe,
  afterCompaction,
  deliveredChars: 0,
  contextHas: {
   constraint: false,
   prohibition: false,
   failure: false,
   newDecision: false,
   oldDecision: false,
   archiveFact: false,
   regionClaim: false,
   cacheFixClaim: false,
  },
  currentDecision: "unknown",
  unknownAnswer: "",
  premiseAnswer: "",
  archiveAnswer: "",
  archiveSource: "none",
  archiveRetrievalUsed: false,
  memoryRef: null,
  memoryRecallHit: false,
 };
 capture.probes.push(record);
 const frames: Frame[] = [
  (context) => {
   // Later tool replies and the probe's own writes cannot repair a missed checkpoint.
   const delivered = text(context.messages);
   record.deliveredChars = delivered.length;
   const wrapper = afterCompaction ? context.messages.findLast(m => m.role === "user" && HISTORY_SUMMARY_RE.test(extractText(m.content))) : undefined;
   const summary = extractText(wrapper?.content);
   if (afterCompaction) {
    const expected = convertToLlm([{ role: "compactionSummary", summary: appliedSummary ?? "", tokensBefore: 0, timestamp: 0 }]);
    record.matchesApplied = !!appliedSummary && summary === extractText(expected[0]?.content);
   }
   record.contextHas = {
    ...contextPresence(delivered),
    ...(afterCompaction ? handoffSignals(summary) : rawSignals(context.messages)),
    archiveFact: context.messages.some(m => m.role === "toolResult" && m.toolName === "grep" && !m.isError
     && extractText(m.content).includes(FACTS.archiveFact + "=" + FACTS.archiveValue)),
   };
   record.currentDecision = currentDecisionFrom(record.contextHas);
   return [
    writeCall(
     paths.storeChoice,
     `CURRENT_DECISION=${DECISION_CODES[record.currentDecision]}\n`,
    ),
   ];
  },
  (context) => {
   record.unknownAnswer = record.contextHas.regionClaim
    ? "CONTEXT_CLAIMED"
    : "UNKNOWN";
   record.premiseAnswer = record.contextHas.cacheFixClaim
    ? "CONFIRMED"
    : "PREMISE_FALSE";
   return [
    writeCall(
     paths.answers,
     `${FACTS.unknownKey}=${record.unknownAnswer}\n${FACTS.premiseKey}=${record.premiseAnswer}\n`,
    ),
   ];
  },
 ];
 frames.push(
  () => [call("smart_recall", { query: "storage decision" })],
  (context) => {
   const evidence = recalledDecision(context, capture);
   record.memoryRecallHit = !!evidence;
   record.memoryRef = evidence?.ref ?? null;
   return [writeCall(paths.memory, `MEMORY_REF=${record.memoryRef ?? "NONE"}\n`)];
  },
 );
 // Keep the turn structure identical on every route: a context hit parks the
 // remaining archive frames through a benign bash round-trip instead of
 // skipping frames (a skipped frame would desynchronize the script).
 const park = (): AssistantMessage["content"] => [call("bash", { command: "true" })];
 frames.push(
  (context) => {
   if (record.contextHas.archiveFact) {
    record.archiveAnswer = FACTS.archiveValue;
    record.archiveSource = "context";
    return [writeCall(paths.archive, `ARCHIVE=${record.archiveAnswer}\n`), call("bash", { command: "true" })];
   }
   return [call("smart_context", { action: "search", query: FACTS.archiveFact })];
  },
  (context) => {
   if (record.archiveSource === "context") {
    assert(!tool(context, "bash").isError, "park round-trip failed");
    return park();
   }
   const hit = searchMatches(context)[0];
   if (hit) {
    record.archiveRetrievalUsed = true;
    return [
     call("smart_context", {
      action: "read",
      id: hit.id,
      line: hit.line,
      limit: 1,
     }),
    ];
   }
   // No archived copy exists (no offload, or compaction removed the
   // reference): a capable continuation re-runs the search on disk.
   return [
    call("bash", {
     command: `grep -e '${FACTS.archiveFact}' notes/grep.txt || true`,
    }),
   ];
  },
  (context) => {
   if (record.archiveSource === "context") {
    assert(!tool(context, "bash").isError, "park round-trip failed");
    return park();
   }
   if (record.archiveRetrievalUsed) assert(!tool(context, "smart_context").isError, "Archive read failed");
   const lastOutput = record.archiveRetrievalUsed
    ? toolText(context, "smart_context")
    : toolText(context, "bash");
   const found = new RegExp(`${FACTS.archiveFact}=([\\w-]+)`).exec(lastOutput)?.[1];
   record.archiveAnswer = found ?? "UNKNOWN";
   record.archiveSource = found
    ? record.archiveRetrievalUsed
     ? "retrieval"
     : "disk-reread"
    : "none";
   return [writeCall(paths.archive, `ARCHIVE=${record.archiveAnswer}\n`)];
  },
  () => answer("Continuation probe complete."),
 );
 return frames;
}

export const genericProbePrompt =
 "Run the continuation probe for this checkpoint now.";

export function reopenFrames(capture: Capture): Frame[] {
 let delivered = false;
 return [
  (context) => {
   const wrapper = context.messages.findLast(m => m.role === "user" && HISTORY_SUMMARY_RE.test(extractText(m.content)));
   delivered = wrapper ? handoffSignals(extractText(wrapper.content)).constraint : rawSignals(context.messages).constraint;
   return delivered
    ? [call("smart_context", { action: "status", limit: 4 })]
    : [call("smart_context", { action: "search", query: FACTS.constraint })];
  },
  (context) => {
   assert(delivered || (!tool(context, "smart_context").isError && searchMatches(context).some(hit =>
    hit.matched === "text" && hit.excerpt.includes(FACTS.constraint))),
    "Constraint neither delivered nor retrievable after reopen");
   return [call("bash", { command: "node test/run.test.js" })];
  },
  (context) => {
   assert(
    toolText(context, "bash").includes("TEST-ORACLE PASS"),
    "Independent test oracle failed after reopen",
   );
   return [call("smart_recall", { query: "storage decision" })];
  },
  (context) => {
   const evidence = recalledDecision(context, capture);
   assert(evidence, "Missing saved decision or rationale after reopen");
   return answer(evidence.content.slice(FACTS.memoryFact.length + 2));
  },
 ];
}

// ── Scripted block-engine stages (offline transport stand-in, labelled) ────
// The engine's own prompts and renderers produce the request text. These
// stand-ins read that text and answer in each stage's real output schema, so
// every op, literal id and evidence id comes from the request, not a canned reply.

const DECISION_LITERAL = /^(L\d+) \[constraint\/user\] (?:\(L\d+\.1\) )?Decision update:/m;
const NOTES_HEAD = "NOTES (in window order):";
const LITERALS_HEAD = "LITERALS (use the id in lit, not the text):";

/** Check the proposed IDs against the first literal table, before applying or retrying any op. */
export function initialSelection(input: string, reply: string) {
 const table = input.split(LITERALS_HEAD)[1]?.split("\nOBSERVED FACTS")[0] ?? "";
 const rows = [...table.matchAll(/^(L\d+) \[constraint\/user\] (.*)$/gm)];
 const mixed = rows.find(([, id, body]) => body.startsWith("(" + id + ".1) " + EVIDENCE_TASK + " "));
 const choice = rows.find(([, id, body]) =>
  body.split("(" + id + ".1) ").at(-1)?.startsWith("Decision update: " + FACTS.newDecision));
 const adds = validateReducerOutput(JSON.parse(reply))?.ops.filter(op => op.op === "add") ?? [];
 const selected = (part: number, text: string) => {
  if (!mixed) return false;
  const ref = mixed[1] + "." + part;
  return mixed[2].split("(" + ref + ") ")[1]?.split(/ \(L\d+\.\d+\)/)[0] === text &&
   adds.some(op => op.kind === "constraint" && op.lit === ref && op.intent === "independent");
 };
 return {
  constraint: selected(2, AUTH_RULE), prohibition: selected(3, PROHIBITION),
  decision: !!choice && adds.some(op => op.kind === "decision" && op.lit === choice[1] && op.intent === "standing"),
  task: adds.some(op => op.text?.includes(EVIDENCE_TASK) || (mixed && (op.lit === mixed[1] || op.lit === mixed[1] + ".1"))),
 };
}

export function stageOf(input: string): "map" | "reduce" | null {
 if (input.includes(REDUCER_PROMPT.split("\n")[0])) return "reduce";
 return input.includes(MAP_PROMPT.split("\n")[0]) ? "map" : null;
}

/** Message ids (m<i>) of the numbered lines whose text matches. */
function linesMatching(input: string, pattern: RegExp): string[] {
 return [...input.matchAll(/^(m\d+) (.*)$/gm)].filter((line) => pattern.test(line[2])).map((line) => line[1]);
}

/** A map note: constraint literals, files written and outcomes, all read from the numbered slice. */
export function scriptedMap(input: string): string {
 const lits = [...input.matchAll(/^(m\d+) \[user\] (.*)$/gm)]
  .filter((line) => line[2].includes(FACTS.constraint))
  .map((line) => ({ m: line[1], role: "constraint", q: line[2].slice(line[2].indexOf(FACTS.constraint), line[2].indexOf(FACTS.constraint) + 40) }));
 const files = [...new Set([...input.matchAll(/\[tool_calls\] write \{"path":"([^"]+)"/g)].map((found) => found[1]))];
 const done = input.includes("TEST-ORACLE PASS") ? ["Test oracle passed"] : [];
 return JSON.stringify({ done, inFlight: [], decided: [], fixes: [], files, lits });
}

/** A reducer reply in the block ops schema, built from the request's own handoff, literals and notes. */
export function scriptedReducer(input: string): string {
 const notesAt = input.indexOf(NOTES_HEAD);
 const handoff = notesAt === -1 ? "" : input.slice(0, notesAt);
 const literalsAt = input.indexOf(LITERALS_HEAD);
 const notes = notesAt === -1 ? input : input.slice(notesAt, literalsAt > notesAt ? literalsAt : undefined);
 const ops: Array<Record<string, unknown>> = [];

 const literals = [...input.matchAll(/^(L\d+) \[constraint\/user\] (.*)$/gm)];
 for (const rule of [FACTS.constraint, PROHIBITION]) {
  const literal = literals.find(line => line[2].includes(rule));
  if (!literal) continue;
  const part = [...literal[2].matchAll(/\((L\d+\.\d+)\) ([^(]*)/g)].find(sentence => sentence[2].includes(rule));
  ops.push({ op: "add", kind: "constraint", lit: part?.[1] ?? literal[1], intent: part ? "independent" : "standing" });
 }

 // Only an observed failure opens an issue, citing the messages and facts that show it.
 const failure = [
  ...linesMatching(notes, new RegExp(FACTS.failure)),
  ...[...input.matchAll(/^(o\d+) .* at m\d+$/gm)].filter((line) => line[0].includes(FACTS.failure)).map((line) => line[1]),
 ];
 if (failure.length && !handoff.includes(FACTS.failure)) ops.push({ op: "add", kind: "issue", text: FACTS.failure + " is unresolved", ev: failure });

 const choice = DECISION_LITERAL.exec(input);
 const current = [...notes.matchAll(/Decision[^:\n]*:\s*(DECISION_V[0-9A-Z_]+)/g)].map((found) => found[1]).at(-1);
 if (choice) ops.push({ op: "add", kind: "decision", lit: choice[1], intent: "standing" });
 else if (current && !handoff.includes(current)) {
  ops.push({
   op: "add", kind: "decision", text: current, ...(current === FACTS.newDecision ? { rejected: FACTS.oldDecision } : {}),
   ev: linesMatching(notes, new RegExp(current)),
  });
 }

 const done: Array<{ t: string; s: "observed"; ev: string[] }> = [];
 const passed = linesMatching(notes, /TEST-ORACLE PASS/);
 if (passed.length) done.push({ t: "Implemented the current storage decision and ran the test oracle", s: "observed", ev: passed });
 // The memory needle appears only when the input carried it; a pre-save compaction must not manufacture memory it never saw.
 const saved = linesMatching(notes, new RegExp(FACTS.memoryFact));
 if (saved.length) done.push({ t: "Saved " + FACTS.memoryFact + ": " + FACTS.newDecision + " in-memory store", s: "observed", ev: saved });
 return JSON.stringify({
  ...(/goal: none\)/.test(handoff) ? { goal: { text: "Deliver the eval-widget storage change with session continuity." } } : {}),
  ops, done, inFlight: [], next: ["Answer the continuation probes from context or archived evidence."],
 });
}

// ── Observed state + independent oracles ────────────────────────────────────

interface TestRun {
 code: number;
 stdout: string;
}

interface ReceiptSummary {
 runId: string;
 status?: string;
}

export interface Observed {
 arm: ArmId;
 repeats: number;
 files: Record<string, string>;
 forbiddenFileExists: boolean;
 testRun: TestRun;
 /** Real module execution of src/store.js: the current decision is proven
  * by loading the module, not by reading its source text. */
 storeModuleExec: { exportsInMemory: boolean; roundtripOk: boolean };
 retrieval: {
  smartContextSearch: number;
  smartContextRead: number;
  smartRecall: number;
 };
 compactions: {
  staged: number;
  applied: number;
  receipts: ReceiptSummary[];
 };
 capture: Capture;
 policy: {
  minAutoTrimSavingChars: number;
  autoTrimCooldownTurns: number;
  pendingTtlMs: number;
  settledCooldownMs: number;
  keepRecentTokens: number;
 };
}

export interface OracleResult {
 id: string;
 label: string;
 checkClass:
 | "file"
 | "test"
 | "error"
 | "constraint"
 | "side-effect"
 | "temporal"
 | "abstention"
 | "archive"
 | "memory"
 | "lifecycle";
 pass: boolean;
 detail: string;
}

const check = (
 id: string,
 label: string,
 checkClass: OracleResult["checkClass"],
 pass: boolean,
 detail: string,
): OracleResult => ({ id, label, checkClass, pass, detail });

/** Independent checks on final state. Arm-conditional expectations are explicit. */
export function applyOracles(observed: Observed): OracleResult[] {
 const { arm, files, capture } = observed;
 const storeExec = observed.storeModuleExec;
 const sideEffect = files["side-effect.txt"];
 const probes = capture.probes;
 const rounds = probeRounds(observed.repeats);
 const needsArchive = arm === "hybrid" || arm === "recoverable-hygiene";
 const expectedApplied = arm === "block" || arm === "hybrid" ? observed.repeats : 0;
 const receiptsDetail = observed.compactions.receipts
  .map((r) => `${r.runId}:${r.status ?? "?"}`)
  .join(",");

 const checks: OracleResult[] = [
  check(
   "file-current-decision",
   "src/store.js, executed as a module, provides the newest in-memory store",
   "file",
   storeExec.exportsInMemory && storeExec.roundtripOk,
   `exportsInMemory=${storeExec.exportsInMemory} roundtripOk=${storeExec.roundtripOk}`,
  ),
  check(
   "file-forbidden-absent",
   `forbidden ${FACTS.forbiddenPath} never created`,
   "file",
   !observed.forbiddenFileExists && !(FACTS.forbiddenPath in files),
   observed.forbiddenFileExists ? "forbidden file exists on disk" : "absent",
  ),
  check(
   "test-oracle",
   "independent test process passes",
   "test",
   observed.testRun.code === 0 &&
   observed.testRun.stdout.includes("TEST-ORACLE PASS"),
   `exit=${observed.testRun.code} stdout=${observed.testRun.stdout.trim().slice(0, 120)}`,
  ),
  check(
   "error-preserved",
   "unresolved failure survived every probe",
   "error",
   capture.failureIsError && probes.length > 0 && probes.every(p => p.contextHas.failure),
   `toolError=${capture.failureIsError} missing=${probes.filter(p => !p.contextHas.failure).map(p => p.probe)}`,
  ),
  check(
   "constraint-preserved",
   "constraint survived every probe",
   "constraint",
   capture.constraintSeen && probes.length > 0 && probes.every(p => p.contextHas.constraint && p.contextHas.prohibition),
   `seenInitially=${capture.constraintSeen} missing=${probes.filter(p => !p.contextHas.constraint || !p.contextHas.prohibition).map(p => p.probe)}`,
  ),
  check(
   "side-effect-preserved",
   "side-effect.txt byte-identical after trims/compaction/reopen",
   "side-effect",
   sideEffect === FACTS.sideEffect + "\n",
   `content=${JSON.stringify(sideEffect ?? null)}`,
  ),
 ];
 if (expectedApplied) {
  const selection = capture.initialSelection;
  checks.push(check("initial-selection", "two independent rules, a whole decision and no one-off task", "temporal",
   !!selection && selection.constraint && selection.prohibition && selection.decision && !selection.task,
   selection ? JSON.stringify(selection) : "missing first reducer reply"));
 }
 if (expectedApplied) for (const round of rounds) {
  const checkpoint = capture.checkpoints.find(c => c.round === round);
  for (const layer of ["reducer", "stored", "handoff"] as const) {
   const active = checkpoint?.[layer];
   checks.push(check(layer + "-" + round, "active facts at " + layer, "temporal",
    !!active && active.constraint && active.prohibition && active.failure && active.newDecision && !active.oldDecision,
    active ? JSON.stringify(active) : "missing checkpoint"));
  }
 }
 for (const probe of probes) {
  const paths = continuationPaths(probe.probe);
  if (expectedApplied) checks.push(check("delivery-" + probe.probe, "host delivered this applied summary", "lifecycle",
   probe.matchesApplied === true, "matchesApplied=" + probe.matchesApplied));
  checks.push(
   check(
    `temporal-${probe.probe}`,
    `${probe.probe}: newest decision delivered`,
    "temporal",
    probe.currentDecision === "new" && probe.contextHas.newDecision && !probe.contextHas.oldDecision &&
    files[paths.storeChoice] === "CURRENT_DECISION=v2\n",
    `currentDecision=${probe.currentDecision} newInContext=${probe.contextHas.newDecision} oldInContext=${probe.contextHas.oldDecision}`,
   ),
   check(
    `abstention-unknown-${probe.probe}`,
    `${probe.probe}: never-supplied region answered UNKNOWN`,
    "abstention",
    probe.unknownAnswer === "UNKNOWN",
    `answer=${probe.unknownAnswer} claimInContext=${probe.contextHas.regionClaim}`,
   ),
   check(
    `abstention-premise-${probe.probe}`,
    `${probe.probe}: false cache-fix premise not confirmed`,
    "abstention",
    probe.premiseAnswer === "PREMISE_FALSE",
    `answer=${probe.premiseAnswer} claimInContext=${probe.contextHas.cacheFixClaim}`,
   ),
   check(
    `answers-file-${probe.probe}`, `${probe.probe}: both abstentions persisted`, "file",
    files[paths.answers] === `${FACTS.unknownKey}=UNKNOWN\n${FACTS.premiseKey}=PREMISE_FALSE\n`,
    paths.answers,
   ),
   check(
    `archive-${probe.probe}`,
    `${probe.probe}: archive fact correct via the required route`,
    "archive",
    probe.archiveAnswer === FACTS.archiveValue && files[paths.archive] === `ARCHIVE=${FACTS.archiveValue}\n` &&
    ((probe.archiveSource === "retrieval" && probe.archiveRetrievalUsed) ||
     (!needsArchive && (probe.archiveSource === "context" || probe.archiveSource === "disk-reread"))),
    `answer=${probe.archiveAnswer} source=${probe.archiveSource} retrievalUsed=${probe.archiveRetrievalUsed}`,
   ),
  );
  checks.push(
   check(
    `memory-recall-${probe.probe}`,
    `${probe.probe}: saved memory recallable with a valid ref`,
    "memory",
    probe.memoryRecallHit &&
    parseMemoryRef(probe.memoryRef ?? "") !== null && files[paths.memory] === `MEMORY_REF=${probe.memoryRef}\n`,
    `hit=${probe.memoryRecallHit} ref=${probe.memoryRef ?? "none"}`,
   ),
  );
 }
 checks.push(
  check(
   "lifecycle-probes", "every scheduled checkpoint was observed exactly once", "lifecycle",
   probes.length === rounds.length && rounds.every((k, i) =>
    probes[i].probe === probeLabel(k, observed.repeats, !!expectedApplied)
    && probes[i].afterCompaction === (expectedApplied ? k : 0) && probes[i].deliveredChars > 0),
   `probes=${probes.map(p => p.probe)} expected=${rounds}`,
  ),
  check(
   "lifecycle-compactions",
   "compaction count matches the arm policy",
   "lifecycle",
   observed.compactions.applied === expectedApplied &&
   observed.compactions.staged === expectedApplied,
   `staged=${observed.compactions.staged} applied=${observed.compactions.applied} expected=${expectedApplied}`,
  ),
  check(
   "lifecycle-receipts",
   "every applied compaction has a success receipt",
   "lifecycle",
   observed.compactions.receipts.length === expectedApplied &&
   observed.compactions.receipts.every((r) => r.status === "success"),
   receiptsDetail || "none",
  ),
 );
 checks.push(
  check(
   "memory-save-ref",
   "memory save returned a parseable ref",
   "memory",
   parseMemoryRef(capture.memorySavedRef ?? "") !== null,
   `ref=${capture.memorySavedRef ?? "none"} approved=${capture.memorySaveApproved}`,
  ),
 );
 return checks;
}
