import { shellOperands, tokenizeShell, type ShellFileOperations } from "./shell-tokens.ts";

// Words that only introduce the command that follows them.
export const COMMAND_PREFIX_WORDS = new Set(["if", "then", "elif", "else", "do", "while", "until", "!", "{", "time", "exec"]);

// Branch-creating flags take a name; the rest are start points or targets.
const GIT_BRANCH_VALUE_FLAGS = new Set(["-b", "-B", "-c", "-C", "--orphan"]);
const GIT_APPLY_NO_WORKTREE = new Set(["--check", "--stat", "--numstat", "--summary", "--cached"]);

/** Git subcommands that rewrite the working tree with no path the parser can name. */
const GIT_STASH_READONLY = new Set(["list", "show", "drop", "clear", "store", "create"]);

export function gitUnknownWrite(subcommand: string | undefined, rest: string[]): boolean {
  switch (subcommand) {
    case "checkout":
    case "switch": {
      const targets = rest.filter((word, i) => (word === "-" || !word.startsWith("-")) && !GIT_BRANCH_VALUE_FLAGS.has(rest[i - 1]));
      return targets.length > 0;
    }
    case "stash": {
      // A message flag before any subcommand makes this an implicit push; its value is not a subcommand.
      const first = rest.find(word => !word.startsWith("-") || word === "-m" || word === "--message");
      if (first === "-m" || first === "--message") return true;
      return !GIT_STASH_READONLY.has(first ?? "") && !rest.slice(0, first === undefined ? rest.length : rest.indexOf(first)).some(word => word === "-h" || word === "--help");
    }
    case "clean": {
      const dryRun = rest.some(word => word === "--dry-run" || /^-[A-Za-z]*n/.test(word) && !word.startsWith("--"));
      return !dryRun && rest.some(word => word === "--force" || word === "--interactive" || /^-[A-Za-z]*[fi]/.test(word) && !word.startsWith("--"));
    }
    case "apply": return !rest.some(word => GIT_APPLY_NO_WORKTREE.has(word));
    case "reset": return rest.some(arg => arg === "--hard" || arg === "--merge" || arg === "--keep");
    case "merge":
    case "pull": return true;
    default: return false;
  }
}

/** Literal pathspecs of a git checkout/restore; unknownWrite when the scope is the whole tree or no entry is literal. */
export function gitPathspecOperations(words: string[], start: number): ShellFileOperations {
  const operands = words.slice(start).filter(word => word !== "--" && !word.startsWith("-"));
  const modified = shellOperands(words, start);
  const wholeTree = operands.some(word => word === "." || word === "..");
  const allDropped = operands.length > 0 && modified.length === 0;
  return { modified, deleted: [], ...(wholeTree || allDropped ? { unknownWrite: true } : {}) };
}

// Commands whose plain use only reads. Anything else (interpreters, xargs, tee, awk, wrappers) stays unknown.
const READ_ONLY_SHELL_COMMANDS = new Set([
  "rg", "grep", "egrep", "fgrep", "cat", "head", "tail", "wc", "nl", "ls", "pwd", "cd", "echo", "printf", "seq", "true",
  "cut", "tr", "column", "jq", "diff", "cmp", "comm", "stat", "file", "du", "basename", "dirname", "realpath",
  "readlink", "which", "shasum", "sha256sum", "md5", "sort", "uniq", "find", "git", "sed",
]);
const READ_ONLY_GIT_SUBCOMMANDS = new Set(["status", "diff", "log", "show", "grep", "blame", "ls-files", "rev-parse"]);
// find actions that run, delete or write; `-fprint*` covers -fprint, -fprint0 and -fprintf.
const FIND_UNSAFE_RE = /^-(?:exec|execdir|ok|okdir|delete|fprint\w*|fls)$/;
// sed is accepted only as a line-range printer: `w`, `e`, `r` and `s///w` can write, run or read.
const SED_PRINT_SCRIPT_RE = /^(?:\d+|\$)(?:,(?:\d+|\$))?p$/;
/** Unquoted globs, any expansion or substitution, or unbalanced quotes make a command's effect unknowable here. */
function hasShellExpansion(command: string): boolean {
  let quote: "'" | "\"" | null = null;
  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }
    if (char === "\\") {
      index++;
      continue;
    }
    if (char === "`" || (char === "$" && /[\w{(@*#?!$-]/.test(command[index + 1] ?? ""))) return true;
    if (quote === "\"") {
      if (char === "\"") quote = null;
      continue;
    }
    if (char === "'" || char === "\"") quote = char;
    else if (char === "*" || char === "?" || char === "[") return true;
    else if ((char === "<" || char === ">") && command[index + 1] === "(") return true;
  }
  return quote !== null;
}

function readOnlySedArgs(args: string[]): boolean {
  let quiet = false;
  const scripts: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "-n" || arg === "--quiet" || arg === "--silent") quiet = true;
    else if (arg === "-e") scripts.push(args[++index] ?? "");
    else if (arg === "-E" || arg === "-r") continue;
    else if (arg.startsWith("-")) return false;
    else if (!scripts.length) scripts.push(arg);
  }
  return quiet && scripts.length > 0 && scripts.every(script => SED_PRINT_SCRIPT_RE.test(script));
}

function readOnlyGitArgs(args: string[]): boolean {
  let index = 0;
  while (args[index] === "-C" || args[index] === "--no-pager") index += args[index] === "-C" ? 2 : 1;
  // `-c` can set core.pager or diff.external, so any other global option is unknown.
  if (!READ_ONLY_GIT_SUBCOMMANDS.has(args[index] ?? "")) return false;
  // Git accepts abbreviated options such as --op for --open-files-in-pager.
  return args.slice(index + 1).every(arg => !/^(?:-O|--ext(?:-|$)|--textc|--out|--op)/.test(arg)
    && (args[index] !== "grep" || !/^-[A-Za-z]*O/.test(arg)));
}

export function readOnlyShellSegment(words: string[]): boolean {
  if (!words.length) return true;
  const [head, ...args] = words;
  // Bare names only: `./rg` or `/tmp/cat` could be anything; `X=1 cmd` and `&` change how it runs.
  if (head.includes("/") || head.includes("=") || !READ_ONLY_SHELL_COMMANDS.has(head) || args.includes("&")) return false;
  switch (head) {
    case "find": return !args.some(arg => FIND_UNSAFE_RE.test(arg));
    case "rg": return !args.some(arg => arg.startsWith("--pre"));
    case "sort": return !args.some(arg => /^-[A-Za-z]*o/.test(arg) || arg.startsWith("--o") || arg.startsWith("--co"));
    case "file": return !args.some(arg => /^-[A-Za-z]*C/.test(arg) || arg.startsWith("--co"));
    case "uniq": return args.filter(arg => !arg.startsWith("-")).length < 2; // a second operand is an output file
    case "sed": return readOnlySedArgs(args);
    case "git": return readOnlyGitArgs(args);
    default: return true;
  }
}

/**
 * True only when every pipeline segment and line provably just reads: an allowlisted command, no
 * expansion, substitution, glob or heredoc, and redirects only to /dev/null or a file descriptor.
 * Fails closed; used to let a research rewind remove read-only shell exchanges.
 */
export function isReadOnlyShellCommand(command: string): boolean {
  if (!command.trim() || hasShellExpansion(command)) return false;
  const tokens = tokenizeShell(command);
  let words: string[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token.kind === "heredoc") return false;
    if (token.kind === "redirect") {
      const target = tokens[index + 1];
      if (target?.kind !== "word" || !(target.value === "/dev/null" || /^&[\d-]$/.test(target.value))) return false;
      index++;
    } else if (token.kind === "separator") {
      if (token.value === "&" || !readOnlyShellSegment(words)) return false;
      words = [];
    } else {
      words.push(token.value);
    }
  }
  return readOnlyShellSegment(words);
}
