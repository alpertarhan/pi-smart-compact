import type { LlmMessage } from "../../../shared/src/types.ts";
import { NO_OP_RE } from "../../../shared/src/constants.ts";
import { CODEMODE_TOOL, classifyToolOperation, normalizeToolName, shellCommandArgument } from "../domain/tool-semantics.ts";
import { extractText, isNestedFileCall, nativeFileOperation, toolCallForResult, toolCallsForResult, type ToolCallIndex } from "../utils/extraction.ts";
import type { ScanResult } from "./scan-window.ts";

/** A successful status command can report either state. Do not infer clean from missing output. */
export function lastWorktreeState(scan: ScanResult, messages: readonly LlmMessage[]) {
 for (let index = messages.length - 1; index >= 0; index--) {
  const result = messages[index];
  if (result.role !== "toolResult") continue;
  const call = toolCallForResult(scan.tcIdx, result.toolCallId ?? "", index);
  const command = shellCommandArgument(call?.arguments);
  if (!command || !/\bgit\b[^\n]*\bstatus\b/.test(command)) continue;
  // A scoped or opaque check invalidates the previous observation without proving the current cwd.
  const sig = scan.resultSignatures.get(index);
  if (!sig || scan.failedResults.has(index) || !/^execute\0(?:bash|shell)\0git status$/.test(sig)) return;
  const output = extractText(result.content).trim();
  if (/^\s*(?:modified:|new file:|deleted:|renamed:|Untracked files:|Unmerged paths:)/m.test(output)) return "dirty";
  return /(?:^|\n)nothing to commit, working tree clean$/.test(output) ? "clean" : undefined;
 }
}

export const suiteOnly = /^(?:(?:verify|run) )?(?:the )?(?:(?:all|every|full|whole|entire|complete) (?:the )?)?(?:\d+ )?(?:tests?|checks?|(?:test )?suites?)(?: passed)?[.!]?$|^(?:tüm|bütün) (?:testler|kontroller) geçti[.!]?$/iu;

const runner = /^(?:bun|npm|pnpm|yarn) (?:run )?/;
const testCommand = /^(?:cd [^&;|]+ && )?(?:(?:bun|npm|pnpm|yarn|cargo|dotnet|go)\s+test|pytest|node --test|vitest run)(?: [^&;|\n]+)?$/;

type FileTask = { name: "read" | "edit" | "write"; path: string; count?: number };

export function fileTask(text: string): FileTask | undefined {
 const claim = text.trim();
 const action = /^(read|wrote|write|edit(?:ed)?|update(?:d)?) (\S.*)$/i.exec(claim);
 if (action) {
  const verb = action[1].toLowerCase();
  return { name: verb === "read" ? "read" : verb.startsWith("w") ? "write" : "edit", path: action[2] };
 }
 const edit = editReceipt(claim);
 if (edit?.path) return { name: "edit", ...edit };
}

function editReceipt(text: string) {
 const receipt = /^(?:Successfully )?replaced (\d+) block(?:\(s\)|s)?(?: in (.+?))?\.?$/i.exec(text);
 if (receipt) return { path: receipt[2] ?? "", count: Number(receipt[1]) };
 const localized = /^(.+)['’]d[ae] (\d+) blok başarıyla değiştirildi\.?$/u.exec(text);
 if (localized) return { path: localized[1], count: Number(localized[2]) };
}

export const fileKey = (name: string, path: string) => name + "\0" + path;

function fileResult(result: LlmMessage) {
 const text = extractText(result.content);
 const counts = new Map<string, number>();
 const add = (path: string, n: number) => counts.set(path, counts.has(path) && counts.get(path) !== n ? -1 : n);
 for (const [line] of text.matchAll(/^.*(?:replaced|edits? applied|blok başarıyla değiştirildi).*$/gim)) {
  const edit = editReceipt(line);
  if (edit) add(edit.path, edit.count);
  const applied = /^(\d+) (?:edits? applied|blocks? replaced)\b/i.exec(line);
  if (applied) add("", Number(applied[1]));
 }
 return { noOp: NO_OP_RE.test(text), counts };
}

type TestReceipt = { name: "test"; target?: string; text: string };

export function receiptTask(claim: string): FileTask | TestReceipt | undefined {
 const text = claim.trim();
 // A failure report can resolve on retry. A claimed success count needs its own receipt, in either word order.
 const outcome = text.replace(/\b(?:\d+ pass(?:ed)?, [1-9]\d* fail(?:ed)?|[1-9]\d* fail(?:ed)?, \d+ pass(?:ed)?)\b/gi, "");
 if (/\b\d+\b/.test(outcome) && /\bpass(?:ed|es|ing)?\b/i.test(outcome)) {
  const target = /^(\S+) [1-9]\d* pass, 0 fail$/.exec(text)?.[1];
  return { name: "test", target, text };
 }
 return fileTask(text);
}

/** A parent citation selects a file only by exact action and path. A later failed attempt invalidates older receipts. */
function indexReceipts(tcIdx: ToolCallIndex, messages: readonly LlmMessage[]) {
 const proofs = new Map<string, Map<number, number>>();
 const tests = new Map<string, Map<string, number>>();
 const results = new Map<string, number>();
 const duplicate = new Set<number>();
 for (const [i, result] of messages.entries()) {
  if (result.role !== "toolResult" || !result.toolCallId) continue;
  const prior = results.get(result.toolCallId) ?? -1;
  const calls = toolCallsForResult(tcIdx, result.toolCallId, i, prior);
  const repeated = (calls.at(-1)?.msgIndex ?? i) <= prior;
  if (repeated) duplicate.add(prior);
  results.set(result.toolCallId, i);
  const seen = new Set<string>();
  let output: ReturnType<typeof fileResult> | undefined;
  const record = (tool: string, args: Record<string, unknown> | undefined, valid: boolean) => {
   if (tool !== "read" && tool !== "edit" && tool !== "write") return;
   const path = args?.path;
   if (typeof path !== "string" || !path.trim() || /\[REDACTED:|…|[\r\n\0]/.test(path)) return;
   const key = fileKey(tool, path);
   const file = valid && !seen.has(key) && args && nativeFileOperation(tool, args);
   seen.add(key);
   const receipt = tool === "read" ? undefined : (output ??= fileResult(result));
   if (!file || receipt?.noOp || (file.count !== undefined && [path, ""].some(p =>
     receipt?.counts.has(p) && receipt.counts.get(p) !== file.count))) {
    proofs.delete(key);
    return;
   }
   const byMessage = proofs.get(key) ?? new Map<number, number>();
   byMessage.set(i, file.count ?? 0);
   proofs.set(key, byMessage);
  };
  for (const call of calls) {
   const name = normalizeToolName(call.name);
   if (name !== CODEMODE_TOOL && name !== "read" && name !== "edit" && name !== "write" && name !== "bash") continue;
   const ok = calls.length === 1 && !repeated && result.isError === false && normalizeToolName(result.toolName) === name
    && !/\[REDACTED:|…|\.\.\./.test(result.toolCallId);
   if (name === "bash") {
    const command = shellCommandArgument(call.arguments)?.trim();
    const run = command && /^(bun|npm|pnpm|yarn|cargo|dotnet|go)[ \t]+test(?:[ \t]+(.+))?$/.exec(command);
    if (!run) continue;
    const [, runner, target] = run;
    const latest = tests.get(runner) ?? new Map<string, number>();
    // A suite or an ambiguous filter can overlap any earlier target for this runner.
    if (!target || !/^[\w./][\w./-]*$/.test(target) || target.includes("...") || (runner === "go" && target === "all")) {
     latest.clear();
    } else if (ok && Object.keys(call.arguments).every(k => k === "command" || k === "timeout")) {
     latest.set(target, i);
     tests.set(runner, latest);
    } else latest.delete(target);
    continue;
   }
   if (name !== CODEMODE_TOOL) {
    record(name, call.arguments, ok);
    continue;
   }
   const nested = result.nestedCalls;
   if (!Array.isArray(nested?.calls)) continue;
   const valid = ok && nested.complete === true && Object.keys(call.arguments).length === 1
    && typeof call.arguments.code === "string" && !!call.arguments.code.trim()
    && nested.calls.every((c, j) => c?.id === result.toolCallId + "/" + (j + 1) && c.argumentsBytes === undefined);
   for (const child of nested.calls) {
    if (child) record(child.name, child.arguments, valid && child.error === undefined && isNestedFileCall(child, result.toolCallId));
   }
  }
 }
 return (index: number, task: FileTask | TestReceipt) => {
  if (duplicate.has(index)) return false;
  // A command signature proves a retry, not the number of tests that passed.
  if (task.name === "test") {
   if (!task.target) return false;
   for (const latest of tests.values()) {
    if (latest.get(task.target) === index) return extractText(messages[index].content).trim() === task.text;
   }
   return false;
  }
  const count = proofs.get(fileKey(task.name, task.path))?.get(index);
  return count !== undefined && (task.count === undefined || count === task.count);
 };
}

export function receiptEvidence(tcIdx: ToolCallIndex, messages: readonly LlmMessage[]) {
 let check: ReturnType<typeof indexReceipts> | undefined;
 return (index: number, task: FileTask | TestReceipt) => (check ??= indexReceipts(tcIdx, messages))(index, task);
}

/** Unsigned claims require a named action. A shared word or an arbitrary tool's output isn't proof. */
export function matchesTask(claim: string, call: { name: string; arguments: Record<string, unknown> }, suite: boolean): boolean {
 const text = claim.trim().replace(/[.!]$/, "");
 const operation = classifyToolOperation(call.arguments, call.name);
 if (operation === "unknown") {
  const fn = typeof call.arguments.code === "string" && /^(\w+)\(\);?$/.exec(call.arguments.code);
  return !!fn && text === "Run " + fn[1];
 }
 const command = shellCommandArgument(call.arguments)?.trim();
 if (!command || operation !== "execute") return false;
 const task = text.replace(/^(?:(?:first|last) )?(?:run|ran|retry|check) /i, "").replace(/ (?:passed|succeeded|failed|fails)$/i, "");
 if (task === command || task === "\x60" + command + "\x60") return true;
 if (/^[\w.-]+$/.test(command) && text.startsWith(command + ": ")) return true;
 if (testCommand.test(command)) {
  if (suiteOnly.test(text)) return suite;
  if (/^(?:run (?:the )?selected tests|one test passed)$/i.test(text)) return true;
  const subject = /^(?:the )?([\w.-]+) tests?(?: is failing)?$/i.exec(text)?.[1];
  if (subject && command.endsWith(" test " + subject)) return true;
  const ticket = /^tested (#\d+)$/i.exec(text)?.[1];
  return !!ticket && command.endsWith(" -t '" + ticket + "'");
 }
 if (/^(?:verify|check) [\w.-]+$/.test(command)) return text.toLowerCase().replace(" the ", " ") === command;
 const name = /^(?:the )?([\w:-]+)(?: job)?(?: is failing(?: with exit code \d+)?| failed| passed| succeeded)?$/i.exec(text)?.[1];
 if (!name || !/^[\w.:-]+(?: [\w.:-]+)*(?: && [\w.:-]+(?: [\w.:-]+)*)*$/.test(command)) return false;
 return command.split(" && ").some(part => part.replace(runner, "") === name.toLowerCase());
}
