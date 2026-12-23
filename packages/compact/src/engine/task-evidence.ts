import type { LlmMessage } from "../../../shared/src/types.ts";
import { classifyToolOperation, extractToolPath, shellCommandArgument } from "../domain/tool-semantics.ts";
import { extractText, toolCallForResult } from "../utils/extraction.ts";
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

/** Unsigned claims require a named action. A shared word or an arbitrary tool's output isn't proof. */
export function matchesTask(claim: string, call: { name: string; arguments: Record<string, unknown> }, suite: boolean): boolean {
 const text = claim.trim().replace(/[.!]$/, "");
 const operation = classifyToolOperation(call.arguments, call.name);
 if (operation === "read" || operation === "mutate") {
  const path = extractToolPath(call.arguments);
  const action = operation === "read" ? /^read /i : /^(?:wrote|edited|updated|write|edit|update) /i;
  return !!path && action.test(text) && text.replace(action, "") === path;
 }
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
