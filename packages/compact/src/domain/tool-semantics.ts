/**
 * Tool classification by argument shape, with normalized names used only to
 * safely break ties that arguments cannot resolve (read/search/list/delete and
 * ambiguous `text` payloads).
 *
 * Shell command execution remains a distinct operation. A conservative parser
 * exposes only explicit literal mutation targets for extraction provenance.
 * Pure: no I/O, no async, no globals.
 */
import { createHash } from "node:crypto";
import { normalize } from "node:path";
import { literalShellPath, shellOperands, tokenizeShell, type ShellFileOperations } from "./shell-tokens.ts";
import { COMMAND_PREFIX_WORDS, gitPathspecOperations, gitUnknownWrite, isReadOnlyShellCommand } from "./shell-read-only.ts";
export { isReadOnlyShellCommand };
export { exitOneIsExpectedNoMatch } from "./shell-exit.ts";

type Args = Record<string, unknown>;

/**
 * Argument keys that carry a file path. `path` is near-universal; the others
 * cover common casing/word variants seen across Pi tools and MCP servers.
 */
const PATH_KEYS = [
  "path", "file_path", "filePath", "filename", "file",
  "target_file", "file_uri", "absolute_path",
] as const;

/**
 * Argument keys that carry the bytes being written. Deliberately the strict,
 * unambiguously-"content" set only — since `modifiedFiles` is treated as
 * ground truth downstream, we prefer a false-negative (miss a write) over a
 * false-positive (pollute the modified list with a read). Vague keys like
 * `data`/`text` that can also mean options/labels are intentionally excluded.
 */
const PAYLOAD_KEYS = [
  "content", "newText", "oldText", "new_str", "old_str",
  "new_string", "old_string", "edits", "patch", "replacement",
] as const;

/** Argument keys that carry a shell command to execute. */
const COMMAND_KEYS = ["command", "cmd", "script"] as const;

/** The shell command of a tool-call argument record, if any. */
export function shellCommandArgument(args: unknown): string | undefined {
  const record = args && typeof args === "object" ? (args as Args) : null;
  return record
    ? COMMAND_KEYS.map((key) => record[key]).find((value): value is string => typeof value === "string")
    : undefined;
}

function hasPresent(args: Args, keys: readonly string[]): boolean {
  // `!= null` so an empty-string payload (write empty file) still counts as
  // "present" — presence of the arg is the signal, not its value.
  return keys.some(k => args[k] != null);
}

/**
 * Extract a non-empty file-path argument from a tool call, covering common key
 * names. Returns undefined when no usable path is present.
 */
export function extractToolPath(args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const a = args as Args;
  for (const k of PATH_KEYS) {
    const v = a[k];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return undefined;
}

/** Explicit instruction/skill sources stay inline even when their read is recoverable. */
export function isInstructionSource(args: Args): boolean {
  // Graph snippets may address instruction files by qualified symbol rather than path.
  if (typeof args.qualified_name === "string"
    && /(?:^|[./])(?:AGENTS|CLAUDE|GEMINI|SKILL|copilot-instructions|skills?)(?:[./]|$)/i.test(args.qualified_name)) return true;
  return PATH_KEYS.some(key => {
    const source = typeof args[key] === "string" ? args[key].replaceAll("\\", "/") : "";
    return /(?:^|\/)(?:AGENTS|CLAUDE|GEMINI|SKILL|copilot-instructions)\.md$/i.test(source)
      || /(?:^|\/)skills?\//i.test(source);
  });
}

// ponytail: conservative allowlist; retain unknown tools until their side effects are understood.
const READ_ONLY_TOOLS = new Set([
  "read", "grep", "find", "ls", "symbol_search", "module_report", "project_report", "read_symbol", "read_enclosing",
  "search_web", "read_url_content", "find_text_in_url_content", "summarize_url_content", "get_search_content", "fetch_content",
  "lens_diagnostics", "effective_config", "ast_grep_search",
  "search_graph", "trace_path", "get_code_snippet", "get_file_outline", "query_graph", "get_architecture",
  "search_code", "get_graph_schema", "index_status", "check_index_coverage", "detect_changes", "compare_graphs", "list_projects",
]);
export function isReadOnlyResearchTool(toolName: string, input: Args): boolean {
  if (isInstructionSource(input)) return false;
  const name = normalizeToolName(toolName);
  if (name === "smart_context") return ["status", "plan", "search", "read", "trim", "rewind"].includes(String(input.action));
  return READ_ONLY_TOOLS.has(name);
}

/** Tool names compared outside this module: the shell and the script runner. */
export const BASH_TOOL = "bash";
export const CODEMODE_TOOL = "codemode";

/** Shell runs have side effects; only their old text output is archivable, never the call. */
export function isShellTool(toolName: string): boolean {
  return normalizeToolName(toolName) === BASH_TOOL;
}

/** `process` `output` and `list` only observe; `start`, `stop`, `write`, `update` and `clear` change processes. */
export function isProcessReadTool(toolName: string, input: Args): boolean {
  return normalizeToolName(toolName) === "process" && (input.action === "output" || input.action === "list");
}

/**
 * Results a context trim may replace with a digest once old: read-only research,
 * `smart_context read` pages (ephemeral copies of archived text), shell output and
 * `process` output/list. Instruction reads stay in context whichever tool made them.
 */
export function isArchivableToolResult(toolName: string, input: Args): boolean {
  const name = normalizeToolName(toolName);
  if (isInstructionSource(input) || (isShellTool(name) && INSTRUCTION_TEXT_RE.test(shellCommandArgument(input) ?? ""))) return false;
  if (name === "smart_context") return input.action === "read";
  return isShellTool(name) || isProcessReadTool(name, input) || isReadOnlyResearchTool(toolName, input);
}

const SUBJECT_KEYS = ["pattern", "query", "symbol", "url"] as const;

/** The call's subject for a trim digest: file path, first command line, or search pattern. */
export function toolCallSubject(toolName: string, args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const a = args as Args;
  const name = normalizeToolName(toolName);
  if (name === "smart_context") return undefined;
  if (name === BASH_TOOL) {
    const command = COMMAND_KEYS.map(key => a[key]).find((value): value is string => typeof value === "string" && value.trim() !== "");
    const line = command?.split("\n").find(item => item.trim() !== "");
    return line ? "$ " + line : undefined;
  }
  const path = extractToolPath(a);
  if (["read", "read_symbol", "read_enclosing"].includes(name)) return path ? "path: " + path : undefined;
  const key = SUBJECT_KEYS.find(item => typeof a[item] === "string" && a[item] !== "");
  return key ? `${key}: ${a[key]}` : path ? "path: " + path : undefined;
}

function commandFileOperations(words: string[]): ShellFileOperations {
  const modified: string[] = [];
  const deleted: string[] = [];
  if (words[0]?.startsWith("(")) {
    // (rm x) glues the paren to its words; strip both ends so the command is seen.
    words = words.map((word, i) => (i === 0 ? word.replace(/^\(+/, "") : i === words.length - 1 ? word.replace(/\)+$/, "") : word)).filter(Boolean);
  }
  let commandIndex = 0;
  while (commandIndex < words.length) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[commandIndex]) || COMMAND_PREFIX_WORDS.has(words[commandIndex])) {
      commandIndex++;
      continue;
    }
    const wrapper = words[commandIndex].split("/").pop()?.toLowerCase();
    if (wrapper !== "env" && wrapper !== "sudo" && wrapper !== "command" && wrapper !== "nohup") break;
    commandIndex++;
    while (commandIndex < words.length && words[commandIndex].startsWith("-")) commandIndex++;
  }
  let command = words[commandIndex]?.split("/").pop()?.toLowerCase();
  if (!command) return { modified, deleted };
  let operandStart = commandIndex + 1;
  if (command === "git") {
    // Only mv and explicit-path working-tree writers are read here; any other global option leaves git unrecognized.
    while (words[operandStart] === "-C" || words[operandStart] === "-c" || words[operandStart] === "--no-pager") operandStart += words[operandStart] === "--no-pager" ? 1 : 2;
    if (words[operandStart] === "mv") {
      command = "mv";
      operandStart++;
    } else {
      const rest = words.slice(operandStart + 1);
      const dashes = rest.indexOf("--");
      const flags = dashes < 0 ? rest : rest.slice(0, dashes);
      if (words[operandStart] === "checkout" && dashes >= 0) {
        return gitPathspecOperations(rest, dashes);
      }
      if (words[operandStart] === "restore") {
        const index = flags.some(word => word === "--staged" || /^-[A-Za-z]*S/.test(word));
        const tree = flags.some(word => word === "--worktree" || /^-[A-Za-z]*W/.test(word));
        if (index && !tree) return { modified, deleted };
        // A separate source value ("-s main", "--source main") is no path.
        const paths = rest.filter((_, i) => !(i > 0 && (rest[i - 1] === "-s" || rest[i - 1] === "--source")));
        return gitPathspecOperations(paths, 0);
      }
      if (words[operandStart] === "rm") {
        if (flags.some(word => word === "--cached" || word === "--dry-run" || /^-[^-]*n/.test(word))) return { modified, deleted };
        return { modified, deleted: shellOperands(rest, 0) };
      }
      if (gitUnknownWrite(words[operandStart], rest)) return { modified, deleted, unknownWrite: true };
    }
  }
  if (command === "sed") {
    // In-place sed: identify the script operand so it is never recorded as
    // the edited file. The script is the first operand unless
    // -e/--expression or -f/--file supplies it; every other literal operand
    // is an edited file. Backup suffixes (-i.bak, BSD's -i '') are options or
    // an empty word, so they never reach the operand walk.
    // In-place gate: bare/attached -i ("-i", "-i.bak", BSD's separate suffix
    // word), or a bundle of sed's value-less flags with i followed only by
    // more such flags or a suffix separator ("-ni", "-Ei.bak", "-Ei~").
    // Attached scripts ("-ffixes.sed", "-es/a/b/") never match.
    // Last raw operand, ignoring trailing valueless flags (-n): GNU option
    // permutations can place flags after the target (sed 's/a/b/' -i f -n).
    // Nonliteral words ($F) are kept as the selection and rejected after.
    const lastOperand = (rest: string[]): string | undefined => {
      for (let i = rest.length - 1; i >= 0; i--) {
        if (!rest[i].startsWith("-")) return rest[i];
      }
      return undefined;
    };
    const recordLastTarget = (rest: string[]): ShellFileOperations => {
      const lastRaw = lastOperand(rest);
      if (lastRaw !== undefined && literalShellPath(lastRaw) === lastRaw && !/^(?:s|y)\//.test(lastRaw)) {
        modified.push(lastRaw);
      }
      return { modified, deleted };
    };
    if (words.slice(commandIndex + 1).some(word => /^-i/.test(word) || /^-[nErszu]*i(?:[nErszu]*$|[^A-Za-z])/.test(word) || word.startsWith("--in-place"))) {
      // BSD's ambiguous bare suffix (`sed -i bak 's/a/b/' f`: suffix or GNU
      // script — the dialect cannot be decided). Original last-target
      // behavior: record the last raw operand when it is a literal path, and
      // never when it is not (`$F`) or script-like (`s/…/…/`, `/addr/…`).
      const args = words.slice(commandIndex + 1);
      const bareIndex = args.indexOf("-i");
      const ambiguous = args[bareIndex + 1];
      // A script already supplied before the bare -i (first bare operand, or
      // any -e/-f/--expression/--file form) means the word after -i is the
      // GNU input file, not a BSD suffix — the normal walk records it.
      // The GNU final-input inference applies only when the word after the
      // bare -i is the LAST operand: with a script already supplied and
      // nothing following, BSD's suffix reading would have to edit stdin.
      const scriptBefore =
        bareIndex !== -1 &&
        args.slice(0, bareIndex).some(
          (word) =>
            !word.startsWith("-") ||
            word.startsWith("-e") ||
            word.startsWith("-f") ||
            word.startsWith("--expression") ||
            word.startsWith("--file"),
        );
      const finalTarget = scriptBefore && bareIndex === args.length - 2;
      if (
        !scriptBefore &&
        bareIndex !== -1 &&
        ambiguous !== undefined &&
        !ambiguous.startsWith("-") &&
        !ambiguous.startsWith(".") &&
        !ambiguous.includes("/")
      ) {
        // Address scripts (/^$/d) usually carry regex metachars the literal
        // filter already rejects; only the s|y prefix is excluded explicitly.
        // A no-target command may leave a path-looking last word — harmless:
        // trackFileOps only records successful executions, and genuine
        // literal absolute targets (/tmp/a.ts) stay valid files.
        return recordLastTarget(args.slice(bareIndex + 2));
      }
      if (scriptBefore && !finalTarget) {
        // Script supplied AND operands follow (-i .bak file, -i bak file):
        // valid BSD suffix+input; the dialect is ambiguous, so keep main's
        // conservative last-target rule and never fabricate the suffix.
        return recordLastTarget(args.slice(bareIndex + 1));
      }
      let scriptSeen = false;
      let options = true;
      for (let index = commandIndex + 1; index < words.length; index++) {
        const word = words[index];
        if (options && word === "--") {
          options = false;
          continue;
        }
        // shortcut: after a bare -i with no script yet supplied, a dotted
        // word is BSD's separate suffix (sed -i .bak 's/a/b/' f); it is
        // skipped, never the script or a file. With the script already
        // supplied before the -i, a final dotted word is the GNU input file
        // (.env, ./src/a.ts): BSD's suffix reading would have to edit stdin.
        // (The empty BSD suffix `sed -i '' s/…/ f` never appears as a word:
        // the tokenizer drops empty quotes.)
        if (
          options &&
          !finalTarget &&
          word === "-i" &&
          words[index + 1] !== undefined &&
          !words[index + 1].startsWith("-") &&
          words[index + 1].startsWith(".")
        ) {
          index++;
          continue;
        }
        if (options && (word === "-e" || word === "--expression" || word === "-f" || word === "--file")) {
          index++; // the option's value is a script (or script file), never an edited file
          scriptSeen = true;
          continue;
        }
        if (
          options &&
          (word.startsWith("--expression=") ||
            word.startsWith("--file=") ||
            /^-[ef]./.test(word)) // attached -es/a/b/ or -fscript.sed
        ) {
          scriptSeen = true;
          continue;
        }
        if (options && word.startsWith("-")) continue;
        // The script decision runs on the RAW word, before literalShellPath:
        // scripts freely contain $, [], (), * … and must still consume the
        // script slot, or the real file would be mistaken for the script.
        if (!scriptSeen) {
          scriptSeen = true; // first bare operand is the script
          continue;
        }
        const target = literalShellPath(word);
        if (target) modified.push(target);
      }
    }
    return { modified, deleted };
  }
  const operands = shellOperands(words, operandStart);
  if (!operands.length) return { modified, deleted };
  if (command === "rm" || command === "unlink") {
    deleted.push(...operands);
  } else if (command === "touch" || command === "tee") {
    modified.push(...operands);
  } else if (command === "cp" || command === "install") {
    modified.push(operands[operands.length - 1]);
  } else if (command === "mv") {
    deleted.push(...operands.slice(0, -1));
    modified.push(operands[operands.length - 1]);
  }
  return { modified, deleted };
}

const INSTRUCTION_TEXT_RE = /(?:AGENTS|CLAUDE|GEMINI|SKILL|copilot-instructions)\.md|(?:^|[\s/'"])skills?\//i;

/** Calls a research rewind may remove: read-only research tools, plus shell commands that provably only read. */
export function isRemovableResearchCall(toolName: string, input: Args): boolean {
  if (isReadOnlyResearchTool(toolName, input)) return true;
  if (!isShellTool(toolName)) return false;
  const command = shellCommandArgument(input);
  // Instruction reads stay in context whichever tool made them.
  return command !== undefined && !INSTRUCTION_TEXT_RE.test(command) && isReadOnlyShellCommand(command);
}

export function extractShellFileOperations(args: unknown): ShellFileOperations {
  const command = shellCommandArgument(args);
  if (!command) return { modified: [], deleted: [] };
  const tokens = tokenizeShell(command);
  const modified: string[] = [];
  const deleted: string[] = [];
  let unknownWrite = false;
  let words: string[] = [];
  // After `cd sub` relative paths no longer resolve against the session directory, so they are unknown.
  let movedDirectory = false;
  const keep = (files: string[], into: string[]) => {
    for (const file of files) {
      if (movedDirectory && !file.startsWith("/")) unknownWrite = true;
      else into.push(file);
    }
  };
  const flushCommand = () => {
    const operations = commandFileOperations(words);
    if (operations.unknownWrite) unknownWrite = true;
    keep(operations.modified, modified);
    keep(operations.deleted, deleted);
    if ((words[0] === "cd" || words[0] === "pushd") && words[1] !== ".") movedDirectory = true;
    words = [];
  };
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.kind === "heredoc") continue;
    if (token.kind === "separator") {
      flushCommand();
    } else if (token.kind === "redirect") {
      const target = tokens[index + 1]?.kind === "word" ? literalShellPath(tokens[index + 1].value) : undefined;
      if (target) keep([target], modified);
      if (target) index++;
    } else {
      words.push(token.value);
    }
  }
  flushCommand();
  return {
    modified: Array.from(new Set(modified)),
    deleted: Array.from(new Set(deleted.filter(file => !modified.includes(file)))),
    ...(unknownWrite ? { unknownWrite } : {}),
  };
}

/**
 * File paths a call reads (read-only tools carrying a path) or writes/deletes (mutating
 * tools by `classifyToolOperation`, plus literal shell targets). `path.normalize` only:
 * relative and absolute forms never match, so an unknown relation stays unsuperseded.
 */
export function fileOperationPaths(name: string, args: unknown): { reads: string[]; writes: string[]; unknownWrite?: boolean } {
  const input = args && typeof args === "object" ? args as Args : {};
  const path = extractToolPath(input);
  const writes: string[] = [];
  let unknownWrite = false;
  if (isShellTool(name)) {
    const shell = extractShellFileOperations(input);
    writes.push(...shell.modified, ...shell.deleted);
    unknownWrite = shell.unknownWrite === true;
  } else if (path && ["mutate", "delete"].includes(classifyToolOperation(input, name))) {
    writes.push(path);
  }
  return {
    reads: path && !writes.length && isReadOnlyResearchTool(name, input) ? [normalize(path)] : [],
    writes: Array.from(new Set(writes.map(item => normalize(item)))),
    ...(unknownWrite ? { unknownWrite } : {}),
  };
}

export type ToolOperation = "read" | "search" | "list" | "mutate" | "delete" | "execute" | "unknown";

/** Normalize provider wrappers and spelling differences without merging namespaces. */
export function normalizeToolName(name: unknown): string {
  if (typeof name !== "string") return "";
  return name
    .replace(/^functions[.:/_-]+/i, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function nameHas(name: string, hints: readonly string[]): boolean {
  const words = name.split("_");
  return hints.some(hint => words.includes(hint));
}

/**
 * Tool operation taxonomy. Argument shape is authoritative;
 * normalized names only disambiguate otherwise-safe path/text and access calls.
 */
export function classifyToolOperation(args: unknown, toolName?: string): ToolOperation {
  const a = args && typeof args === "object" ? args as Args : {};
  const name = normalizeToolName(toolName);
  const hasPath = extractToolPath(a) !== undefined;

  if (hasPath && hasPresent(a, PAYLOAD_KEYS)) return "mutate";
  if (hasPresent(a, COMMAND_KEYS)) return "execute";
  if (hasPath && hasPresent(a, ["text"]) && nameHas(name, ["write", "edit", "patch", "replace", "append", "create", "update", "insert"])) return "mutate";
  if (hasPath && nameHas(name, ["delete", "remove", "unlink"])) return "delete";
  if (hasPresent(a, ["pattern", "query", "glob"]) || nameHas(name, ["grep", "search", "find", "glob", "rg"])) return "search";
  if (nameHas(name, ["list", "ls", "tree"])) return "list";
  if (hasPath || nameHas(name, ["read"])) return "read";
  return "unknown";
}
export type JsonCompatibleValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | JsonCompatibleValue[]
  | { [key: string]: JsonCompatibleValue };

/** Copy of `value` cut to the given string, array, key and depth limits. */
export function boundedJsonPreview(
  value: unknown,
  limits: { string: number; array: number; keys: number; depth: number },
  depth = 0,
): JsonCompatibleValue {
  if (typeof value === "string") {
    return value.length > limits.string ? value.slice(0, limits.string) + "…" : value;
  }
  if (value == null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object") return undefined;
  if (depth >= limits.depth) return "[bounded]";
  const next = (item: unknown) => boundedJsonPreview(item, limits, depth + 1);
  if (Array.isArray(value)) return value.slice(0, limits.array).map(next);
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .slice(0, limits.keys)
      .map(([key, item]) => [key, next(item)]),
  );
}

function stableValue(value: unknown): JsonCompatibleValue {
  if (Array.isArray(value)) return value.map(stableValue);
  if (
    value == null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object") return undefined;
  return Object.fromEntries(
    Object.entries(value as Args)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, stableValue(item)]),
  );
}

const WORKING_DIRECTORY_KEYS = ["cwd", "workdir", "workDir", "workingDirectory", "working_directory", "working_dir"] as const;

function simpleCommand(raw: string): string {
  return raw.trim()
    .replace(/\s+/g, " ")
    .split(" ")
    .filter(token => token !== "--" && !/^--?(?:retry|force|runInBand|no-cache|verbose|silent)(?:=|$)/i.test(token))
    .join(" ");
}

function commandIdentity(args: Args, legacy = false): string {
  const raw = shellCommandArgument(args) ?? "";
  // Keep quoting and embedded flags intact. Escapes and multiline scripts require an exact retry.
  let identity: string;
  if (legacy) identity = simpleCommand(raw);
  else if (/[\x60\\\r\n]/.test(raw)) identity = "\0literal\0" + raw;
  else if (/['"]/.test(raw)) identity = "\0literal\0" + raw.trim().replace(/"[^"]*"|'[^']*'|[ \t]+/g, part => part.trim() ? part : " ");
  else identity = simpleCommand(raw);
  // Keep legacy unscoped signatures. Never resolve a tool's path against the reader's cwd.
  for (const key of WORKING_DIRECTORY_KEYS) {
    const dir = args[key];
    if (typeof dir === "string" && dir) identity += "\0" + key + "=" + JSON.stringify(dir);
  }
  return identity;
}

/** Recover a lossy pre-quotation signature only from the actual call that produced the failure. */
export function originalCommandSignature(stored: string, name: string, args: Args): string | undefined {
  if (!shellCommandArgument(args) || stored !== "execute\0" + normalizeToolName(name) + "\0" + commandIdentity(args, true)) return;
  return toolOperationSignature(name, args);
}

/** Stable identity for deciding whether a later call is a retry of an earlier one. */
export function toolOperationSignature(toolName: string, args: Record<string, unknown>): string {
  const operation = classifyToolOperation(args, toolName);
  const name = normalizeToolName(toolName);
  const command = shellCommandArgument(args);
  if (operation === "execute" && !command?.trim()) return "execute\0" + name + "\0";
  if (operation === "unknown" || operation === "search" || args.script !== undefined || (command && /[\r\n]/.test(command))) {
    // Bind retries to the script and arguments without copying them into the block or prompt.
    const json = JSON.stringify(stableValue(args));
    const key = !name || json === "{}" || json.includes("[REDACTED:") ? "" : createHash("sha256").update(json).digest("hex");
    return (operation === "unknown" ? "free" : operation) + "\0" + name + "\0hash\0" + key;
  }
  if (operation === "execute") return operation + "\0" + name + "\0" + commandIdentity(args);
  const target = extractToolPath(args);
  if (target) return operation + "\0" + name + "\0" + target.replace(/\\/g, "/");
  return operation + "\0" + name + "\0" + JSON.stringify(stableValue(args));
}

export function sameToolOperation(
  left: { name: string; arguments: Record<string, unknown> },
  right: { name: string; arguments: Record<string, unknown> },
): boolean {
  const sig = toolOperationSignature(left.name, left.arguments);
  return canMatchOperation(sig) && sig === toolOperationSignature(right.name, right.arguments);
}

/** Distinct commands or worktrees can have the same scrubbed text. */
export function canMatchOperation(sig: string): boolean {
  return !sig.endsWith("\0") && !sig.includes("[REDACTED:");
}
