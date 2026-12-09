export interface ShellFileOperations {
  modified: string[];
  deleted: string[];
  /** The command changes working-tree contents without naming a file (checkout of a branch, reset --hard, pull ...). */
  unknownWrite?: boolean;
}

interface ShellToken {
  /** `heredoc` carries the delimiter; its body is skipped, never tokenized as shell. */
  kind: "word" | "separator" | "redirect" | "heredoc";
  value: string;
}

interface PendingHeredoc {
  delimiter: string;
  stripTabs: boolean;
}

/** Index just past the terminator line of each pending heredoc, in order; the command end if one is missing. */
function skipHeredocBodies(command: string, start: number, heredocs: PendingHeredoc[]): number {
  let cursor = start;
  for (const { delimiter, stripTabs } of heredocs) {
    while (cursor < command.length) {
      const end = command.indexOf("\n", cursor);
      const line = command.slice(cursor, end < 0 ? command.length : end);
      cursor = end < 0 ? command.length : end + 1;
      if ((stripTabs ? line.replace(/^\t+/, "") : line) === delimiter) break;
    }
  }
  return cursor;
}

export function tokenizeShell(command: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  const heredocs: PendingHeredoc[] = [];
  let word = "";
  let quote: "'" | "\"" | null = null;
  let hereString = false;
  const flush = () => {
    if (word && !hereString) tokens.push({ kind: "word", value: word });
    if (word) hereString = false;
    word = "";
  };
  for (let index = 0; index < command.length; index++) {
    const char = command[index];
    if (char === "\\" && quote !== "'" && index + 1 < command.length) {
      if (command[index + 1] === "\n") index++; // line continuation joins lines; it is no operand
      else if (command[index + 1] === "\r" && command[index + 2] === "\n") index += 2;
      else word += command[++index];
      continue;
    }
    if (char === "'" || char === "\"") {
      if (!quote) quote = char;
      else if (quote === char) quote = null;
      else word += char;
      continue;
    }
    if (quote) {
      word += char;
      continue;
    }
    if (/\s/.test(char)) {
      flush();
      if (char === "\n") {
        hereString = false;
        tokens.push({ kind: "separator", value: char });
        // Heredoc bodies are data (scripts, test files), not shell: `x => y` there is no redirect.
        if (heredocs.length) index = skipHeredocBodies(command, index + 1, heredocs.splice(0)) - 1;
      }
      continue;
    }
    if (command.startsWith("<<<", index)) {
      // Here-string: no body follows; its one operand is data, not a path. Still not read-only.
      flush();
      tokens.push({ kind: "heredoc", value: "" });
      hereString = true;
      index += 2;
      continue;
    }
    if (char === "<" && command[index + 1] === "<") {
      flush();
      let cursor = index + 2;
      const stripTabs = command[cursor] === "-";
      if (stripTabs) cursor++;
      while (command[cursor] === " " || command[cursor] === "\t") cursor++;
      let delimiter = "";
      let delimiterQuote: string | null = null;
      for (; cursor < command.length; cursor++) {
        const next = command[cursor];
        if (delimiterQuote) {
          if (next === delimiterQuote) delimiterQuote = null;
          else delimiter += next;
        } else if (next === "'" || next === "\"") {
          delimiterQuote = next;
        } else if (/[\s;&|<>()]/.test(next)) {
          break;
        } else if (next !== "\\") {
          delimiter += next;
        }
      }
      tokens.push({ kind: "heredoc", value: delimiter });
      if (delimiter) heredocs.push({ delimiter, stripTabs });
      index = cursor - 1;
      continue;
    }
    if (char === ">" || char === ";" || char === "|"
      || (char === "&" && command[index + 1] === "&")
      // A lone & separates commands (`a& b`), unless it belongs to `&>`, `>&` or `<&`.
      || (char === "&" && command[index + 1] !== ">" && command[index - 1] !== ">" && command[index - 1] !== "<")) {
      flush();
      hereString = false;
      if (char === ">") {
        const append = command[index + 1] === ">";
        if (append) index++;
        tokens.push({ kind: "redirect", value: append ? ">>" : ">" });
      } else {
        const paired = (char === "|" && command[index + 1] === "|")
          || (char === "&" && command[index + 1] === "&");
        if (paired) index++;
        tokens.push({ kind: "separator", value: paired ? char + char : char });
      }
      continue;
    }
    word += char;
  }
  flush();
  return tokens;
}

export function literalShellPath(token: string | undefined): string | undefined {
  if (!token || token.startsWith("-") || token === "/dev/null" || token === "." || token === ".." || token.startsWith(":")) return undefined;
  if (/[\u0000$*?\[\]{}()<>|;&]/.test(token) || /^\d+$/.test(token)) return undefined;
  return token;
}

export function shellOperands(words: string[], start: number): string[] {
  const operands: string[] = [];
  let options = true;
  for (let index = start; index < words.length; index++) {
    const word = words[index];
    if (options && word === "--") {
      options = false;
      continue;
    }
    if (options && word.startsWith("-")) continue;
    const target = literalShellPath(word);
    if (target) operands.push(target);
  }
  return operands;
}
