import { describe, it, expect } from "bun:test";
import {
  classifyToolOperation, extractShellFileOperations, extractToolPath, fileOperationPaths, isReadOnlyShellCommand, isRemovableResearchCall, isArchivableToolResult, isReadOnlyResearchTool, normalizeToolName,
  toolCallSubject, exitOneIsExpectedNoMatch,
} from "../src/domain/tool-semantics.ts";

describe("classifyToolOperation by argument shape", () => {
  it("classifies path + content payload as mutates (name-agnostic)", () => {
    // Unknown names on purpose: classification is by argument shape, not name.
    expect(classifyToolOperation({ path: "a.ts", content: "x" })).toBe("mutate");
    expect(classifyToolOperation({ file_path: "a.ts", content: "x" })).toBe("mutate");
    expect(classifyToolOperation({ filePath: "a.ts", newText: "b", oldText: "a" })).toBe("mutate");
    expect(classifyToolOperation({ path: "a.ts", edits: [{ oldText: "a", newText: "b" }] })).toBe("mutate");
    expect(classifyToolOperation({ path: "a.ts", patch: "@@ diff @@" })).toBe("mutate");
    expect(classifyToolOperation({ path: "a.ts", replacement: "y" })).toBe("mutate");
    expect(classifyToolOperation({ target_file: "a.ts", old_str: "x", new_str: "y" })).toBe("mutate");
    expect(classifyToolOperation({ file_uri: "file:///a.ts", old_string: "x", new_string: "y" })).toBe("mutate");
    expect(classifyToolOperation({ path: "a.ts", content: "" })).toBe("mutate"); // empty-file write still mutates
  });

  it("classifies command args as executes (name-agnostic)", () => {
    expect(classifyToolOperation({ command: "npm test" })).toBe("execute");
    expect(classifyToolOperation({ cmd: "ls" })).toBe("execute");
    expect(classifyToolOperation({ script: "build.sh" })).toBe("execute");
  });

  it("classifies path-only as accesses (read/grep/find/ls)", () => {
    expect(classifyToolOperation({ path: "a.ts" })).toBe("read");
    expect(classifyToolOperation({ path: "a.ts", pattern: "foo" })).toBe("search"); // grep: pattern is NOT a payload
    expect(classifyToolOperation({ file_path: "a.ts", limit: 10 })).toBe("read");
  });

  it("classifies non-file / non-command tools as other", () => {
    expect(classifyToolOperation({})).toBe("unknown");
    expect(classifyToolOperation({ questions: [] })).toBe("unknown"); // ask_user
    expect(classifyToolOperation({ name: "foo", id: 1 })).toBe("unknown"); // process-like
  });

  it("guards against non-object / nullish args", () => {
    expect(classifyToolOperation(undefined)).toBe("unknown");
    expect(classifyToolOperation(null)).toBe("unknown");
    expect(classifyToolOperation("string")).toBe("unknown");
  });

  it("treats path + payload as mutates even when a command key is also present", () => {
    // A write tool that happens to log a command is still a write.
    expect(classifyToolOperation({ path: "a.ts", content: "x", command: "echo done" })).toBe("mutate");
  });
});

describe("classifyToolOperation", () => {
  it("classifies the fine EESV operation taxonomy", () => {
    expect(classifyToolOperation({ path: "a.ts" }, "functions.read")).toBe("read");
    expect(classifyToolOperation({ path: "a.ts", pattern: "foo" }, "grep")).toBe("search");
    expect(classifyToolOperation({ path: "src" }, "list_files")).toBe("list");
    expect(classifyToolOperation({ absolute_path: "a.ts", old_string: "x", new_string: "y" }, "mcp__edit_file")).toBe("mutate");
    expect(classifyToolOperation({ path: "a.ts" }, "delete_file")).toBe("delete");
    expect(classifyToolOperation({ command: "bun test" }, "bash")).toBe("execute");
    expect(classifyToolOperation({}, "ask_user")).toBe("unknown");
  });

  it("uses a mutation tool name only as a safe path + text tie-breaker", () => {
    expect(classifyToolOperation({ path: "a.ts", text: "x" }, "read_text_file")).toBe("read");
    expect(classifyToolOperation({ target_file: "a.ts", text: "x" }, "mcp__write_file")).toBe("mutate");
    expect(classifyToolOperation({ path: "a.ts", text: "x" })).toBe("read");
  });

  it("normalizes provider wrappers and separators", () => {
    expect(normalizeToolName("functions.readFile")).toBe("read_file");
  });
});

describe("extractToolPath", () => {
  it("returns the path across common key names", () => {
    expect(extractToolPath({ path: "a.ts" })).toBe("a.ts");
    expect(extractToolPath({ file_path: "a.ts" })).toBe("a.ts");
    expect(extractToolPath({ filePath: "a.ts" })).toBe("a.ts");
    expect(extractToolPath({ filename: "a.ts" })).toBe("a.ts");
    expect(extractToolPath({ file: "a.ts" })).toBe("a.ts");
    expect(extractToolPath({ target_file: "a.ts" })).toBe("a.ts");
    expect(extractToolPath({ file_uri: "file:///a.ts" })).toBe("file:///a.ts");
    expect(extractToolPath({ absolute_path: "/a.ts" })).toBe("/a.ts");
  });

  it("returns undefined when no usable path is present", () => {
    expect(extractToolPath({})).toBeUndefined();
    expect(extractToolPath({ path: "" })).toBeUndefined(); // empty path is not usable
    expect(extractToolPath({ path: 42 })).toBeUndefined(); // non-string ignored
    expect(extractToolPath(undefined)).toBeUndefined();
    expect(extractToolPath(null)).toBeUndefined();
  });
});

describe("isArchivableToolResult", () => {
  it.each([
    "fetch_content", "lens_diagnostics", "effective_config", "ast_grep_search",
    "search_graph", "trace_path", "get_code_snippet", "get_file_outline", "query_graph", "get_architecture",
    "search_code", "get_graph_schema", "index_status", "check_index_coverage", "detect_changes", "compare_graphs", "list_projects",
  ])("recognizes known read-only research tool %s without merging namespaces", name => {
    expect(isReadOnlyResearchTool(name, {})).toBe(true);
    expect(isReadOnlyResearchTool("functions." + name, {})).toBe(true);
    expect(isArchivableToolResult(name, {})).toBe(true);
    expect(isReadOnlyResearchTool("untrusted_server__" + name, {})).toBe(false);
  });

  it("keeps mutating tools, unknown operations and graph reads of instruction sources", () => {
    for (const name of ["index_repository", "delete_project", "ingest_traces", "manage_adr", "ast_grep_replace", "process", "ask_user", "smart_save_memory"]) {
      expect(isReadOnlyResearchTool(name, {})).toBe(false);
    }
    expect(isReadOnlyResearchTool("get_code_snippet", { qualified_name: "repo.AGENTS.Rules" })).toBe(false);
    expect(isReadOnlyResearchTool("get_code_snippet", { qualified_name: "repo.assets.skills.workflow.SKILL" })).toBe(false);
    expect(isReadOnlyResearchTool("get_file_outline", { file_path: "AGENTS.md" })).toBe(false);
  });

  it("admits shell output and smart_context reads without widening read-only research", () => {
    expect(isArchivableToolResult("functions.bash", { command: "bun test" })).toBe(true);
    expect(isReadOnlyResearchTool("bash", { command: "bun test" })).toBe(false);
    expect(isArchivableToolResult("read", { path: "src/a.ts" })).toBe(true);
    expect(isArchivableToolResult("smart_context", { action: "read", id: "x" })).toBe(true);
    for (const action of ["status", "search", "plan", "trim", "rewind"]) {
      expect(isArchivableToolResult("smart_context", { action })).toBe(false);
      expect(isReadOnlyResearchTool("smart_context", { action })).toBe(true);
    }
    expect(isArchivableToolResult("write", { path: "a", content: "x" })).toBe(false);
    expect(isArchivableToolResult("custom_tool", {})).toBe(false);
    expect(isArchivableToolResult("read", { path: "/repo/AGENTS.md" })).toBe(false);
  });

  it("admits process output and list, never actions that change processes", () => {
    for (const action of ["output", "list"]) {
      expect(isArchivableToolResult("process", { action, id: "proc_1" })).toBe(true);
      expect(isArchivableToolResult("functions.process", { action })).toBe(true);
      // Rewind removal and early offload keep their own allowlist.
      expect(isReadOnlyResearchTool("process", { action })).toBe(false);
    }
    for (const action of ["start", "stop", "write", "update", "clear", undefined]) {
      expect(isArchivableToolResult("process", { action })).toBe(false);
    }
    expect(isArchivableToolResult("other__process", { action: "output" })).toBe(false);
  });
});

describe("toolCallSubject", () => {
  it("names the path, first command line, or search pattern", () => {
    expect(toolCallSubject("read_symbol", { path: "src/a.ts", symbol: "run" })).toBe("path: src/a.ts");
    expect(toolCallSubject("bash", { command: "\n  bun test\nbun run build" })).toBe("$   bun test");
    expect(toolCallSubject("grep", { pattern: "TODO", path: "src" })).toBe("pattern: TODO");
    expect(toolCallSubject("ls", { path: "src" })).toBe("path: src");
    expect(toolCallSubject("smart_context", { action: "read", id: "x" })).toBeUndefined();
    expect(toolCallSubject("read", {})).toBeUndefined();
  });
});

describe("fileOperationPaths", () => {
  it("separates read targets from written, edited and deleted targets", () => {
    expect(fileOperationPaths("read", { path: "./src/a.ts" })).toEqual({ reads: ["src/a.ts"], writes: [] });
    expect(fileOperationPaths("grep", { pattern: "x", path: "src/" })).toEqual({ reads: ["src/"], writes: [] });
    expect(fileOperationPaths("grep", { pattern: "x" })).toEqual({ reads: [], writes: [] });
    expect(fileOperationPaths("write", { path: "src/a.ts", content: "" })).toEqual({ reads: [], writes: ["src/a.ts"] });
    expect(fileOperationPaths("edit", { path: "src/x/../a.ts", oldText: "a", newText: "b" })).toEqual({ reads: [], writes: ["src/a.ts"] });
    expect(fileOperationPaths("delete_file", { path: "src/a.ts" })).toEqual({ reads: [], writes: ["src/a.ts"] });
    expect(fileOperationPaths("bash", { command: "sed -i '' 's/a/b/' src/a.ts && echo x > out.txt; rm -f old.ts" }))
      .toEqual({ reads: [], writes: ["src/a.ts", "out.txt", "old.ts"] });
    expect(fileOperationPaths("bash", { command: "cat src/a.ts" })).toEqual({ reads: [], writes: [] });
  });

  it("ignores unknown tools and non-object arguments", () => {
    expect(fileOperationPaths("mystery", { path: "src/a.ts" })).toEqual({ reads: [], writes: [] });
    expect(fileOperationPaths("read", null)).toEqual({ reads: [], writes: [] });
    expect(fileOperationPaths("read", { path: "AGENTS.md" })).toEqual({ reads: [], writes: [] });
  });
});

describe("fileOperationPaths unknownWrite", () => {
  it("passes the flag through with no pseudo-path", () => {
    expect(fileOperationPaths("bash", { command: "git switch main" })).toEqual({ reads: [], writes: [], unknownWrite: true });
    expect(fileOperationPaths("bash", { command: "git switch main && rm old.ts" })).toEqual({ reads: [], writes: ["old.ts"], unknownWrite: true });
  });
  it("omits the flag otherwise", () => {
    expect(fileOperationPaths("bash", { command: "git status" })).toEqual({ reads: [], writes: [] });
    expect(fileOperationPaths("bash", { command: "git checkout -- a" })).toEqual({ reads: [], writes: ["a"] });
    expect(fileOperationPaths("read", { path: "src/a.ts" }).unknownWrite).toBeUndefined();
  });
});

describe("extractShellFileOperations with a single &", () => {
  it("splits a backgrounded command from the next one", () => {
    expect(extractShellFileOperations({ command: "touch a & rm b" })).toEqual({ modified: ["a"], deleted: ["b"] });
    expect(extractShellFileOperations({ command: "sleep 1 & rm x" })).toEqual({ modified: [], deleted: ["x"] });
  });
});

describe("extractShellFileOperations after cd", () => {
  it("does not record relative operands against the session directory", () => {
    expect(extractShellFileOperations({ command: "cd sub && rm a.ts" })).toEqual({ modified: [], deleted: [], unknownWrite: true });
    expect(extractShellFileOperations({ command: "cd pkg && rm package.json" })).toEqual({ modified: [], deleted: [], unknownWrite: true });
    expect(extractShellFileOperations({ command: "pushd sub; echo x > out.txt" })).toEqual({ modified: [], deleted: [], unknownWrite: true });
  });

  it("still records absolute paths and operands before the cd", () => {
    expect(extractShellFileOperations({ command: "rm a.ts && cd sub && rm /tmp/b.ts" })).toEqual({ modified: [], deleted: ["a.ts", "/tmp/b.ts"] });
  });

  it("keeps recording after cd to the current directory", () => {
    expect(extractShellFileOperations({ command: "cd . && rm a.ts" })).toEqual({ modified: [], deleted: ["a.ts"] });
  });
});

describe("extractShellFileOperations sed in place", () => {
  it("never records the sed script as the edited file", () => {
    // The real 15:34 compaction recorded "s/\\u2192/→/g" as a modified file:
    // with a non-literal target ($F) the script was the only operand left.
    expect(extractShellFileOperations({ command: "sed -i 's/\\\\u2192/→/g' $F" })).toEqual({ modified: [], deleted: [] });
  });

  it("records the literal file when the script is the first operand", () => {
    expect(extractShellFileOperations({ command: "sed -i 's/a/b/g' src/a.ts" })).toEqual({ modified: ["src/a.ts"], deleted: [] });
    expect(extractShellFileOperations({ command: "sed -i '' 's/a/b/' src/a.ts" })).toEqual({ modified: ["src/a.ts"], deleted: [] });
    expect(extractShellFileOperations({ command: "sed -i.bak 's/a/b/' src/a.ts" })).toEqual({ modified: ["src/a.ts"], deleted: [] });
  });

  it("treats -e/--expression and -f/--file values as scripts, not files", () => {
    expect(extractShellFileOperations({ command: "sed -i -e 's/a/b/' -e 's/c/d/' src/a.ts src/b.ts" }))
      .toEqual({ modified: ["src/a.ts", "src/b.ts"], deleted: [] });
    expect(extractShellFileOperations({ command: "sed --in-place --expression='s/a/b/' src/a.ts" }))
      .toEqual({ modified: ["src/a.ts"], deleted: [] });
    expect(extractShellFileOperations({ command: "sed -i -f fixes.sed src/a.ts" }))
      .toEqual({ modified: ["src/a.ts"], deleted: [] });
    expect(extractShellFileOperations({ command: "sed --file=fixes.sed --in-place src/a.ts" }))
      .toEqual({ modified: ["src/a.ts"], deleted: [] });
  });

  it("records every edited file when the script leaves earlier ones unrecorded", () => {
    // The old last-operand rule recorded only src/b.ts here.
    expect(extractShellFileOperations({ command: "sed -i 's/a/b/' src/a.ts src/b.ts" }))
      .toEqual({ modified: ["src/a.ts", "src/b.ts"], deleted: [] });
  });

  it("records the literal file when the script itself is not a literal path", () => {
    // Scripts freely contain $, [], (), + — the script slot must still be
    // consumed, or the real file is mistaken for the script.
    expect(extractShellFileOperations({ command: "sed -i 's/foo(/bar(/' src/a.ts" }))
      .toEqual({ modified: ["src/a.ts"], deleted: [] });
    expect(extractShellFileOperations({ command: "sed -i '/^$/d' src/a.ts" }))
      .toEqual({ modified: ["src/a.ts"], deleted: [] });
    expect(extractShellFileOperations({ command: "sed -i 's/[0-9]+/N/g' src/a.ts" }))
      .toEqual({ modified: ["src/a.ts"], deleted: [] });
    expect(extractShellFileOperations({ command: "sed -i 's/a/b/;s/c/d/' src/a.ts" }))
      .toEqual({ modified: ["src/a.ts"], deleted: [] });
    expect(extractShellFileOperations({ command: "sed -i -es/a/b/ src/a.ts" }))
      .toEqual({ modified: ["src/a.ts"], deleted: [] });
    expect(extractShellFileOperations({ command: "sed -i '' '/^$/d' src/a.ts" }))
      .toEqual({ modified: ["src/a.ts"], deleted: [] });
  });

  it("records bundled -ni flags and BSD's separate dotted suffix", () => {
    expect(extractShellFileOperations({ command: "sed -ni 's/a/b/' f" })).toEqual({ modified: ["f"], deleted: [] });
    expect(extractShellFileOperations({ command: "sed -in 's/a/b/' f" })).toEqual({ modified: ["f"], deleted: [] });
    expect(extractShellFileOperations({ command: "sed -i .bak 's/a/b/' f" })).toEqual({ modified: ["f"], deleted: [] });
    expect(extractShellFileOperations({ command: "sed -i .bak -e 's/a/b/' f" })).toEqual({ modified: ["f"], deleted: [] });
  });

  it("never treats attached -e/-f scripts as in-place flags", () => {
    // Attached script forms contain dots/slashes and must stay read-only.
    expect(extractShellFileOperations({ command: "sed -ffixes.sed input" })).toEqual({ modified: [], deleted: [] });
    expect(extractShellFileOperations({ command: "sed -fsedscript input" })).toEqual({ modified: [], deleted: [] });
    expect(extractShellFileOperations({ command: "sed -es/a/b/ f" })).toEqual({ modified: [], deleted: [] });
  });

  it("handles the ambiguous bare -i suffix form without fabricating files", () => {
    // `sed -i bak ...` is BSD's separate suffix or GNU's script — undecided,
    // so the bare suffix-shaped word is skipped and the script keeps its slot.
    expect(extractShellFileOperations({ command: "sed -i bak 's/a/b/' file" }))
      .toEqual({ modified: ["file"], deleted: [] });
    expect(extractShellFileOperations({ command: "sed -i bak 's/a/b/' $F" }))
      .toEqual({ modified: [], deleted: [] });
    expect(extractShellFileOperations({ command: "sed -i bak -e 's/a/b/' file" }))
      .toEqual({ modified: ["file"], deleted: [] });
    expect(extractShellFileOperations({ command: "sed -i bak 's/a/b/'" }))
      .toEqual({ modified: [], deleted: [] });
    // GNU slashless scripts keep main's behavior: the file is recorded.
    expect(extractShellFileOperations({ command: "sed -i '3d' file" }))
      .toEqual({ modified: ["file"], deleted: [] });
    expect(extractShellFileOperations({ command: "sed -i d file" }))
      .toEqual({ modified: ["file"], deleted: [] });
    // Absolute literal targets are ordinary files, not address scripts.
    expect(extractShellFileOperations({ command: "sed -i d /tmp/a.ts" }))
      .toEqual({ modified: ["/tmp/a.ts"], deleted: [] });
    expect(extractShellFileOperations({ command: "sed -i bak 's/a/b/' /tmp/a.ts" }))
      .toEqual({ modified: ["/tmp/a.ts"], deleted: [] });
    // A script already supplied before the bare -i: the next word is the file.
    expect(extractShellFileOperations({ command: "sed 's/a/b/' -i file" }))
      .toEqual({ modified: ["file"], deleted: [] });
    expect(extractShellFileOperations({ command: "sed -e 's/a/b/' -i file" }))
      .toEqual({ modified: ["file"], deleted: [] });
    expect(extractShellFileOperations({ command: "sed -f fixes.sed -i file" }))
      .toEqual({ modified: ["file"], deleted: [] });
    expect(extractShellFileOperations({ command: "sed 's/a/b/' -i /tmp/a.ts" }))
      .toEqual({ modified: ["/tmp/a.ts"], deleted: [] });
    expect(extractShellFileOperations({ command: "sed 's/a/b/' -i $F" }))
      .toEqual({ modified: [], deleted: [] });
    // Dotted/relative final targets with the script already supplied.
    expect(extractShellFileOperations({ command: "sed -e 's/a/b/' -i .env" }))
      .toEqual({ modified: [".env"], deleted: [] });
    expect(extractShellFileOperations({ command: "sed 's/a/b/' -i .env" }))
      .toEqual({ modified: [".env"], deleted: [] });
    expect(extractShellFileOperations({ command: "sed 's/a/b/' -i ./src/a.ts" }))
      .toEqual({ modified: ["./src/a.ts"], deleted: [] });
    // Valid BSD suffix+input with the script supplied: only the input is edited.
    expect(extractShellFileOperations({ command: "sed -e 's/a/b/' -i .bak file" }))
      .toEqual({ modified: ["file"], deleted: [] });
    expect(extractShellFileOperations({ command: "sed -f fixes.sed -i bak file" }))
      .toEqual({ modified: ["file"], deleted: [] });
    // GNU two-target form stays conservative: last target only.
    expect(extractShellFileOperations({ command: "sed 's/a/b/' -i f1 f2" }))
      .toEqual({ modified: ["f2"], deleted: [] });
    // Trailing valueless flags are not target operands.
    expect(extractShellFileOperations({ command: "sed 's/a/b/' -i src/a.ts -n" }))
      .toEqual({ modified: ["src/a.ts"], deleted: [] });
    expect(extractShellFileOperations({ command: "sed -i d src/a.ts -n" }))
      .toEqual({ modified: ["src/a.ts"], deleted: [] });
    expect(extractShellFileOperations({ command: "sed 's/a/b/' -i $F -n" }))
      .toEqual({ modified: [], deleted: [] });
    // Unambiguous multi-file form is unchanged.
    expect(extractShellFileOperations({ command: "sed -i 's/a/b/' src/a.ts src/b.ts" }))
      .toEqual({ modified: ["src/a.ts", "src/b.ts"], deleted: [] });
    // Bundled attached suffixes edit the file.
    expect(extractShellFileOperations({ command: "sed -Ei.bak 's/a/b/' f" }))
      .toEqual({ modified: ["f"], deleted: [] });
    expect(extractShellFileOperations({ command: "sed -ni.bak 's/a/b/' f" }))
      .toEqual({ modified: ["f"], deleted: [] });
    expect(extractShellFileOperations({ command: "sed -Ei~ 's/a/b/' f" }))
      .toEqual({ modified: ["f"], deleted: [] });
  });

  it("records nothing for read-only sed or in-place sed without a literal file", () => {
    expect(extractShellFileOperations({ command: "sed -n '40,75p' src/x.ts" })).toEqual({ modified: [], deleted: [] });
    expect(extractShellFileOperations({ command: "sed -i 's/a/b/' *.ts" })).toEqual({ modified: [], deleted: [] });
    expect(extractShellFileOperations({ command: "sed -i 's/a/b/'" })).toEqual({ modified: [], deleted: [] });
  });
});

describe("extractShellFileOperations heredocs", () => {
  it("reads a heredoc body as data, so arrow functions in it are not redirects", () => {
    const command = "cat > /tmp/x.test.ts <<\"EOF\"\nconst t = msgs.map(m => m.text);\nconst k = gaps.filter(g => g.kind === \"x\");\nEOF\nbun test /tmp/x.test.ts";
    expect(extractShellFileOperations({ command })).toEqual({ modified: ["/tmp/x.test.ts"], deleted: [] });
  });

  it("keeps commands after the terminator, honours <<- tab stripping and several heredocs", () => {
    const command = "python3 - <<-'PY' && cat <<A\n\tprint(1 > 0)\n\tPY\nx => y\nA\nrm old.txt";
    expect(extractShellFileOperations({ command })).toEqual({ modified: [], deleted: ["old.txt"] });
  });

  it("keeps a redirect written on the heredoc line itself", () => {
    expect(extractShellFileOperations({ command: "cat <<EOF > notes.md\na => b\nEOF" }).modified).toEqual(["notes.md"]);
  });
});

describe("exitOneIsExpectedNoMatch", () => {
  it.each([
    ["unknown directly before the terminal", "./deploy --quiet && grep -q missing file"],
    ["unknown behind a harmless cd", "./deploy --quiet && cd . && grep -q missing file"],
    ["harmless unknown chain both sides", "cd . && ./deploy --quiet && grep -q missing file"],
    ["env executes the unknown", "env ./deploy --quiet && grep -q missing file"],
    ["assignment runs a substitution", "X=$(./deploy --quiet) && grep -q missing file"],
    ["pipefail producer owns the exit", "set -o pipefail; ./deploy --quiet | grep -q ready"],
    ["unknown pipeline producer before a matching grep", "./deploy --quiet | grep -q ready"],
    ["failable export predecessor", "export -f nonexistent_function && grep -q missing file"],
    ["failable local predecessor", "local X=1 && grep -q missing file"],
    ["redirect hides a failed cd predecessor", "cd /does-not-exist 2>/dev/null && grep -q missing file"],
    ["input redirect fails in the shell before grep", "grep -q needle <missing-file"],
    ["redirect on the terminal pipeline", "ls /tmp/dir 2>/dev/null | grep 2026-11-05"],
  ])("rejects %s", (_label, command) => {
    expect(exitOneIsExpectedNoMatch(command)).toBe(false);
  });

  it.each([
    ["ls piped into grep", "ls /tmp/dir | grep 2026-11-05"],
    ["git-diff producer piped into grep", "git diff main... --stat | tail -1 | grep -i hindsight"],
    ["read-only ;-joined statements", "pwd; ls /tmp/dir | grep 2026-11-05"],
    ["git diff name-only piped into grep", "git diff main... --name-only | grep -i hindsight"],
    ["git diff --exit-code", "git diff --exit-code main -- src/"],
    ["test condition", "test -f /tmp/lock"],
  ])("accepts %s", (_label, command) => {
    expect(exitOneIsExpectedNoMatch(command)).toBe(true);
  });

  it("accepts a read-only multi-statement chain with counting-terminal evidence", () => {
    const chain = 'cd ~/.pi/s && sed -n 682,712p src/index.ts; grep -rn "n" src --include=*.ts | head -3; cd ~/.pi/d && grep -c "n" file.jsonl';
    expect(exitOneIsExpectedNoMatch(chain, { terminalCountZero: true })).toBe(true);
    expect(exitOneIsExpectedNoMatch(chain)).toBe(false); // no zero-count evidence for the cd
  });

  it("accepts a cd predecessor only with a counting terminal that printed zero", () => {
    const command = 'cd /repo/data && grep -c "needle" sessions.jsonl';
    expect(exitOneIsExpectedNoMatch(command)).toBe(false); // no evidence
    expect(exitOneIsExpectedNoMatch(command, { terminalCountZero: false })).toBe(false);
    expect(exitOneIsExpectedNoMatch(command, { terminalCountZero: true })).toBe(true); // grep ran, counted 0
  });

  it.each([
    ["backgrounded search then node", "grep -q pat f & node build.js"],
    ["glued background ampersand", "grep -q pat f& node build.js"],
    ["cd failing at exit 1 (not a directory)", "cd /f-not-dir && grep -q missing file"],
    ["cd failing at exit 1 (too many arguments)", "cd a b && grep -q missing file"],
    ["quiet deploy ;-joined before a benign terminal", "./deploy --quiet; grep -q missing file"],
    ["quiet deploy ||-joined before a benign terminal", "./deploy --quiet || grep -q missing file"],
    ["mutating sed before a zero-count grep", "F=docs/status.md; sed -i 's/a/b/' \"$F\"; grep -c 'x' \"$F\""],
    ["unknown loop body before a benign terminal", "for i in 1 2 3; do bun test t.test.ts 2>&1 | grep -E \"pass|fail\"; done; git diff main... --name-only | grep -i hindsight"],
    ["unknown ;-joined statement", "python check.py; ls /tmp | grep x"],
    ["redirect silences an earlier read error", "cat missing 2>/dev/null; grep -q missing file"],
    ["redirect silences an earlier ||-joined read error", "cat missing 2>/dev/null || grep -q missing file"],
  ])("rejects %s", (_label, command) => {
    expect(exitOneIsExpectedNoMatch(command)).toBe(false);
  });
});

describe("isReadOnlyShellCommand", () => {
  it.each([
    "rg -n \"foo|bar\" src --type ts | head -20 | cut -c1-140",
    "cd /repo; wc -l src/a.ts src/b.ts | sort -n | tail -5",
    "sed -n 40,75p src/x.ts; sed -n '$p' notes.md",
    "git -C repo --no-pager diff --stat && git log --oneline -5",
    "git grep --text --extended-regexp hello",
    "file -b notes.txt | sort --unique",
    "find src -name '*.ts' -type f | wc -l",
    "rg -c foo src 2>/dev/null || echo none",
    "ls src/app | tr '\\n' ' '",
    "echo \"price is 5$\"",
  ])("accepts %s", command => {
    expect(isReadOnlyShellCommand(command)).toBe(true);
  });

  it.each([
    ["sed scripts that write, run or read", "sed -n '1p;w out.txt' a.txt"],
    ["sed substitution with w flag", "sed -n 's/a/b/w out' a.txt"],
    ["sed in place", "sed -i '' 1d a.txt"],
    ["rg preprocessors", "rg --pre=sh foo src"],
    ["git config overrides", "git -c core.pager=sh log"],
    ["git external diff", "git diff --ext-diff"],
    ["git diff output files", "git diff --output=out.patch"],
    ["abbreviated git pager", "git grep --op=less hello"],
    ["bundled git pager", "git grep -nOless hello"],
    ["abbreviated git text conversion", "git grep --textc hello"],
    ["abbreviated external diff", "git log --ext"],
    ["abbreviated git output", "git diff --out=changes.patch"],
    ["git writes", "git branch new-name"],
    ["find actions", "find . -name x -execdir rm {} +"],
    ["find file printers", "find . -fprintf out.txt '%p'"],
    ["command substitution", "cat $(echo a.txt)"],
    ["backticks", "cat `ls`"],
    ["process substitution", "diff <(ls a) <(ls b)"],
    ["variables", "cat \"$FILE\""],
    ["unquoted globs", "wc -l src/*.ts"],
    ["unbalanced quotes", "echo 'oops"],
    ["file redirects", "rg foo > out.txt"],
    ["pipes into a shell", "cat script.sh | sh"],
    ["a second unsafe line", "rg foo\nrm -rf build"],
    ["heredocs", "cat <<EOF\nhello\nEOF"],
    ["interpreters", "python3 -c 'print(1)'"],
    ["background jobs", "rg foo src &"],
    ["a command glued to it with &", "cat a.txt& rm -rf dist"],
    ["a git write glued with &", "cat a.txt& git checkout -- ."],
    ["a build glued with &", "grep -q pat f& node build.js"],
    ["sort compress programs", "sort --compress-program=evil x"],
    ["sort compress programs with a separate word", "sort --compress-program evil x"],
    ["sort compress program abbreviated", "sort --co=evil x"],
    ["sort compress program abbreviated with a separate word", "sort --compress evil x"],
    ["paths as commands", "./rg foo"],
    ["assignments", "LC_ALL=C sort a.txt"],
    ["sort output files", "sort -o out.txt a.txt"],
    ["abbreviated sort output", "sort --o out.txt a.txt"],
    ["compiled magic database", "file -C -m rules"],
    ["bundled file compile flag", "file -bC -m rules"],
    ["abbreviated file compile flag", "file --co -m rules"],
    ["uniq output operands", "uniq in.txt out.txt"],
  ])("rejects %s", (_label, command) => {
    expect(isReadOnlyShellCommand(command)).toBe(false);
  });

  it("keeps instruction reads and non-shell tools on their existing rules", () => {
    expect(isRemovableResearchCall("bash", { command: "rg -n foo src" })).toBe(true);
    expect(isRemovableResearchCall("bash", { command: "cat AGENTS.md" })).toBe(false);
    expect(isRemovableResearchCall("bash", { command: "sed -n 1,40p .pi/skills/x/SKILL.md" })).toBe(false);
    expect(isRemovableResearchCall("read", { path: "src/a.ts" })).toBe(true);
    expect(isRemovableResearchCall("edit", { path: "src/a.ts" })).toBe(false);
  });
});

describe("extractShellFileOperations line continuation", () => {
  it("joins backslash-newline lines instead of recording a newline operand", () => {
    expect(extractShellFileOperations({ command: "rm -rf \\\n  node_modules \\\n  dist" }).deleted).toEqual(["node_modules", "dist"]);
  });
  it("joins backslash-CRLF lines without a carriage-return operand", () => {
    expect(extractShellFileOperations({ command: "rm a \\\r\nb" }).deleted).toEqual(["a", "b"]);
  });
  it("still sees a redirect that follows a continuation", () => {
    expect(extractShellFileOperations({ command: "echo hi \\\n  > out.txt" }).modified).toEqual(["out.txt"]);
    expect(isReadOnlyShellCommand("cat a \\\n  > out.txt")).toBe(false);
  });
});

describe("extractShellFileOperations here-strings", () => {
  it("keeps parsing the commands after a <<< here-string", () => {
    const ops = extractShellFileOperations({ command: 'while read -r f; do echo "$f"; done <<< "$list"\nrm -rf dist\nmv a.ts b.ts' });
    expect(ops.deleted).toEqual(["dist", "a.ts"]);
    expect(ops.modified).toEqual(["b.ts"]);
  });
  it("does not record the here-string operand as a path", () => {
    expect(extractShellFileOperations({ command: "tee out.txt <<< data" })).toEqual({ modified: ["out.txt"], deleted: [] });
  });
  it("still sees a redirect after a here-string", () => {
    expect(extractShellFileOperations({ command: 'cat <<< "x" > out' }).modified).toEqual(["out"]);
    expect(isReadOnlyShellCommand('cat <<< "x" > out')).toBe(false);
  });
  it("does not let an empty here-string operand hide the next command", () => {
    expect(extractShellFileOperations({ command: 'cat <<< ""; rm x' }).deleted).toEqual(["x"]);
    expect(extractShellFileOperations({ command: 'cat <<< "" > out' }).modified).toEqual(["out"]);
  });
  it("keeps a real heredoc and a quoted <<< intact", () => {
    expect(extractShellFileOperations({ command: "cat <<EOF > out\n<<< not shell\nEOF\nrm y" })).toEqual({ modified: ["out"], deleted: ["y"] });
    expect(extractShellFileOperations({ command: 'echo "<<<" > f' }).modified).toEqual(["f"]);
  });
});

describe("extractShellFileOperations command position", () => {
  it.each([
    ["then", "if [ -d build ]; then rm -rf build; fi", ["build"]],
    ["else", "if x; then echo a; else rm -rf old; fi", ["old"]],
    ["do", "for d in a b; do rm -rf dist; done", ["dist"]],
    ["subshell", "( rm -rf dist )", ["dist"]],
    ["tight subshell", "(rm -rf dist)", ["dist"]],
    ["brace group", "{ rm -rf dist; }", ["dist"]],
    ["negation", "! rm x", ["x"]],
    ["if condition", "if rm x; then :; fi", ["x"]],
    ["env wrapper assignment", "env FOO=1 rm -rf x", ["x"]],
    ["assignment before wrapper", "FOO=1 sudo rm x", ["x"]],
    ["assignment", "FOO=1 rm x", ["x"]],
    ["time", "time rm x", ["x"]],
  ])("sees a delete after %s", (_label, command, deleted) => {
    expect(extractShellFileOperations({ command }).deleted).toEqual(deleted);
  });

  it("sees writes after a keyword too", () => {
    expect(extractShellFileOperations({ command: "if x; then touch a; fi" }).modified).toEqual(["a"]);
    expect(extractShellFileOperations({ command: "FOO=1 echo hi > f" }).modified).toEqual(["f"]);
  });

  it.each([
    "echo then > f",
    'cat <<< "x" > out',
    "FOO=1 tee f",
    "if x; then echo a > f; fi",
  ])("never turns the writer %s into a read-only command", (command) => {
    expect(isReadOnlyShellCommand(command)).toBe(false);
  });

  it("keeps a keyword used as an argument an argument", () => {
    expect(extractShellFileOperations({ command: "echo then do else" })).toEqual({ modified: [], deleted: [] });
    expect(extractShellFileOperations({ command: "echo then > f" })).toEqual({ modified: ["f"], deleted: [] });
    expect(extractShellFileOperations({ command: "rm then" }).deleted).toEqual(["then"]);
  });
});

describe("extractShellFileOperations git working-tree writes", () => {
  const ops = (command: string) => extractShellFileOperations({ command });
  const none = { modified: [], deleted: [] };
  it("records paths after -- of git checkout as modified", () => {
    expect(ops("git checkout -- a b")).toEqual({ modified: ["a", "b"], deleted: [] });
    expect(ops("git -C repo checkout HEAD~1 -- src/a.ts")).toEqual({ modified: ["src/a.ts"], deleted: [] });
  });
  it("records git restore paths as modified, skipping the source value", () => {
    expect(ops("git restore a b")).toEqual({ modified: ["a", "b"], deleted: [] });
    expect(ops("git restore --source=HEAD~2 a")).toEqual({ modified: ["a"], deleted: [] });
    expect(ops("git restore -s main -- a")).toEqual({ modified: ["a"], deleted: [] });
    expect(ops("git restore --source main a")).toEqual({ modified: ["a"], deleted: [] });
  });
  it("records git restore --staged only when the working tree is also restored", () => {
    expect(ops("git restore --staged a")).toEqual(none);
    expect(ops("git restore -S a")).toEqual(none);
    expect(ops("git restore --staged --worktree a")).toEqual({ modified: ["a"], deleted: [] });
    expect(ops("git restore -SW a")).toEqual({ modified: ["a"], deleted: [] });
  });
  it("records git rm paths as deleted, but not --cached or a dry run", () => {
    expect(ops("git rm -r src/old a.ts")).toEqual({ modified: [], deleted: ["src/old", "a.ts"] });
    expect(ops("git rm --cached a")).toEqual(none);
    expect(ops("git rm -r --cached -- a")).toEqual(none);
    expect(ops("git rm -n a")).toEqual(none);
  });
  it("treats a short bundle containing n as a git rm dry run", () => {
    expect(ops("git rm -rn x")).toEqual(none);
    expect(ops("git rm -r x")).toEqual({ modified: [], deleted: ["x"] });
  });
  it("records no . or .. or pathspec magic as a path", () => {
    const whole = { modified: [], deleted: [], unknownWrite: true };
    expect(ops("git checkout -- .")).toEqual(whole);
    expect(ops("git restore .")).toEqual(whole);
    expect(ops("git checkout -- ':/'")).toEqual(whole);
    for (const command of ["mv a .", "cp x .", "cp x .."]) {
      const { modified, deleted } = ops(command);
      expect([...modified, ...deleted]).not.toContain(".");
      expect([...modified, ...deleted]).not.toContain("..");
    }
  });
  it("flags whole-tree or non-literal git checkout and restore pathspecs", () => {
    expect(ops("git checkout -- . a.ts")).toEqual({ modified: ["a.ts"], deleted: [], unknownWrite: true });
    expect(ops("git checkout HEAD -- ..")).toEqual({ modified: [], deleted: [], unknownWrite: true });
    expect(ops("git restore -W .")).toEqual({ modified: [], deleted: [], unknownWrite: true });
    expect(ops("git restore --staged --worktree .")).toEqual({ modified: [], deleted: [], unknownWrite: true });
    expect(ops("git restore ':(glob)*.ts'")).toEqual({ modified: [], deleted: [], unknownWrite: true });
    expect(ops("git checkout -- a.ts")).toEqual({ modified: ["a.ts"], deleted: [] });
    expect(ops("git restore --staged .")).toEqual(none);
    for (const command of ["git checkout -- .", "git restore .", "git checkout -- ':/'", "git checkout -- . a.ts"]) expect(isReadOnlyShellCommand(command)).toBe(false);
  });
  it("never makes a git writer read-only", () => {
    for (const command of [
      "git checkout -- a", "git checkout HEAD -- a", "git restore a", "git restore --source=X a", "git restore --staged a",
      "git rm a", "git rm --cached a", "git checkout main", "git switch main", "git stash pop", "git stash apply",
      "git apply p.diff", "git reset --hard", "git merge x", "git pull",
    ]) expect(isReadOnlyShellCommand(command)).toBe(false);
  });
});

describe("extractShellFileOperations unknownWrite", () => {
  const flag = (command: string) => extractShellFileOperations({ command });
  it.each([
    "git clean -f", "git clean -fd", "git clean -xfd", "git clean --force", "git clean -i", "git clean --interactive", "git stash", "git stash push -m x",
    "git stash -q pop", "git stash -m list", "git stash --message list", "git stash -m x list", "git stash branch b", "git stash -u", "git checkout feature", "git checkout -", "git checkout -b new main", "git checkout -B new origin/main", "git switch main", "git switch -",
    "git switch -c new main", "git stash pop", "git stash apply", "git stash pop stash@{1}", "git apply fix.patch", "git apply --index fix.patch",
    "git reset --hard", "git reset --hard HEAD~1", "git reset --keep HEAD~1", "git reset --merge",
    "git merge topic", "git pull", "git pull --rebase origin main",
    "git -C repo --no-pager switch main", "git -c core.x=1 reset --hard",
  ])("flags %s without inventing a path", command => {
    expect(flag(command)).toEqual({ modified: [], deleted: [], unknownWrite: true });
    expect(isReadOnlyShellCommand(command)).toBe(false);
  });
  it.each([
    "git status", "git stash list", "git stash show", "git stash drop", "git stash clear", "git stash store x", "git stash create", "git stash -q list", "git stash -h", "git stash --help",
    "git clean -n", "git clean -nd", "git clean -fn", "git clean --dry-run", "git clean -d", "git checkout", "git checkout -b new", "git switch -c new", "git reset --soft HEAD~1",
    "git reset", "git apply --check fix.patch", "git apply --stat fix.patch", "git apply --cached fix.patch", "git log", "git merge-base a b", "git fetch",
  ])("does not flag %s", command => {
    expect(flag(command).unknownWrite).toBeUndefined();
  });
  it("keeps concrete-path git writers path-based", () => {
    expect(flag("git checkout -- a")).toEqual({ modified: ["a"], deleted: [] });
    expect(flag("git checkout HEAD -- a")).toEqual({ modified: ["a"], deleted: [] });
    expect(flag("git restore a")).toEqual({ modified: ["a"], deleted: [] });
    expect(flag("git rm a")).toEqual({ modified: [], deleted: ["a"] });
  });
  it("sees the write through wrappers, subshells, keywords and chains", () => {
    for (const command of ["env A=1 git switch main", "sudo git reset --hard", "A=1 git pull", "(git merge x)", "if true; then git checkout dev; fi", "echo a && git stash pop", "nohup git apply p.diff"]) {
      expect(flag(command).unknownWrite).toBe(true);
    }
  });
  it("keeps known paths alongside the flag", () => {
    expect(flag("git switch main && rm old.ts")).toEqual({ modified: [], deleted: ["old.ts"], unknownWrite: true });
  });
});

describe("extractShellFileOperations git mv", () => {
  it("records git mv like mv: old path deleted, new path written", () => {
    const expected = extractShellFileOperations({ command: "mv src/a.ts src/b.ts" });
    expect(expected).toEqual({ modified: ["src/b.ts"], deleted: ["src/a.ts"] });
    expect(extractShellFileOperations({ command: "git mv src/a.ts src/b.ts" })).toEqual(expected);
  });
  it("skips git global options and mv flags", () => {
    expect(extractShellFileOperations({ command: "git -C repo --no-pager mv -f a b" })).toEqual({ modified: ["b"], deleted: ["a"] });
    expect(extractShellFileOperations({ command: "git -c core.x=1 mv -k a dir/" })).toEqual({ modified: ["dir/"], deleted: ["a"] });
  });
  it("records several sources moved into a directory", () => {
    expect(extractShellFileOperations({ command: "git mv a b dir" })).toEqual({ modified: ["dir"], deleted: ["a", "b"] });
  });
  it("leaves read-only git subcommands without file operations and never makes git mv read-only", () => {
    expect(extractShellFileOperations({ command: "git status src/a.ts" })).toEqual({ modified: [], deleted: [] });
    expect(isReadOnlyShellCommand("git mv a b")).toBe(false);
  });
});

describe("classifyToolOperation: MCP snake-case edits", () => {
  it("recognizes an MCP str_replace as a mutation without treating path + text universally as one", () => {
    expect(classifyToolOperation({ path: "src/a.ts", old_str: "a", new_str: "b" }, "mcp__fs__str_replace")).toBe("mutate");
    expect(classifyToolOperation({ path: "src/a.ts", text: "find x" }, "search")).not.toBe("mutate");
  });
});
