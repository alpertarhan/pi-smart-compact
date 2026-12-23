import { describe, it, expect } from "bun:test";
import { makeLlmExec, makeLlmResult, makeToolCallMessage, makeToolResultMessage, makeUserMessage } from "./fixtures.ts";
import {
  extractText,
  buildToolCallIndex,
  trackFileOps,
  catalogErrors,
  collectToolEvidence,
  nestedToolCallId,
  isHarnessInjectedText,
  isInjectedMessage,
} from "../src/utils/extraction.ts";
import type { LlmMessage } from "../../shared/src/types.ts";

function msg(
  role: LlmMessage["role"],
  content: string,
  extras?: Partial<LlmMessage>,
): LlmMessage {
  return { role, content, ...extras };
}

describe("extractText", () => {
  it("extracts plain string", () => {
    expect(extractText("hello")).toBe("hello");
  });
  it("extracts text blocks", () => {
    expect(
      extractText([
        { type: "text", text: "hi" },
        { type: "text", text: " there" },
      ]),
    ).toBe("hi there");
  });
  it("returns empty for unknown", () => {
    expect(extractText(42)).toBe("");
  });
});

describe("malformed tool arguments", () => {

  it("does not throw on a non-string nested recipient or id", () => {
    const msgs = [
      makeToolCallMessage("w", "multi_tool_use.parallel", { tool_uses: [{ recipient_name: 17, parameters: {} }, { recipient_name: "functions.read", id: 5, parameters: { path: "a.ts" } }] }),
    ];
    expect(() => buildToolCallIndex(msgs)).not.toThrow();
    expect(() => trackFileOps(msgs)).not.toThrow();
  });

  it("keeps later extraction working after a malformed call", () => {
    const msgs = [
      makeToolCallMessage("a", "ask_user", { question: 7 }), makeToolResultMessage("a", "ask_user", "x"),
      makeToolCallMessage("b", "write", { path: "ok.ts", content: "c" }), makeToolResultMessage("b", "write", "done"),
    ];
    expect(trackFileOps(msgs).modified.map((f) => f.path)).toEqual(["ok.ts"]);
  });
});

describe("duplicate tool call ids", () => {

  it("binds each result to the nearest preceding call with that id", () => {
    const msgs = [
      makeToolCallMessage("id", "write", { path: "a.ts", content: "real change" }), makeToolResultMessage("id", "write", "done"),
      makeToolCallMessage("id", "write", { path: "b.ts", content: "attempted change" }), makeToolResultMessage("id", "write", "failed", true),
    ];
    expect(trackFileOps(msgs).modified.map((f) => f.path)).toEqual(["a.ts"]);
  });

  it("does not borrow a reused retry id's later lint result", () => {
    const errors = catalogErrors([
      makeToolCallMessage("first", "bash", { command: "bun test" }), makeToolResultMessage("first", "bash", "1 fail", true),
      makeToolCallMessage("r", "bash", { command: "bun test" }), makeToolResultMessage("r", "bash", "1 fail", true),
      makeToolCallMessage("r", "bash", { command: "bun lint" }), makeToolResultMessage("r", "bash", "ok"),
    ]);
    expect(errors.map(e => e.resolved)).toEqual([false, false]);
  });

  it("keeps every binding when one id is used by three calls", () => {
    const msgs = ["a.ts", "b.ts", "c.ts"].flatMap((path) => [
      makeToolCallMessage("id", "write", { path, content: "x" }), makeToolResultMessage("id", "write", "done"),
    ]);
    expect(trackFileOps(msgs).modified.map((f) => f.path).sort()).toEqual(["a.ts", "b.ts", "c.ts"]);
    expect(buildToolCallIndex(msgs).size).toBe(1);
  });

  it("describes an error with the call that failed, not the later call with the same id", () => {
    const msgs = [
      makeToolCallMessage("id", "write", { path: "a.ts", content: "x" }), makeToolResultMessage("id", "write", "EACCES: permission denied", true),
      makeToolCallMessage("id", "write", { path: "b.ts", content: "x" }), makeToolResultMessage("id", "write", "done"),
    ];
    const [err] = catalogErrors(msgs);
    expect(err.operationSignature).toContain("a.ts");
    expect(err.operationSignature).not.toContain("b.ts");
  });
});

describe("trackFileOps", () => {
  it("keeps late references and explicit failures without interpreting successful reads as commands", () => {
    const text = "line: ölçüm output value;\n".repeat(1600);
    const { fileOps, errors } = collectToolEvidence([
      makeToolCallMessage("a", "read", { path: "README" }),
      makeToolResultMessage("a", "read", text),
      makeToolCallMessage("b", "read", { path: "NOTES" }),
      makeToolResultMessage("b", "read", text + "docs/last.md\nCommand exited with code 2"),
      makeToolCallMessage("c", "read", { path: "TODO" }),
      makeToolResultMessage("c", "read", "Permission denied", true),
      makeToolCallMessage("d", "bash", { command: "bun test" }),
      makeToolResultMessage("d", "bash", "Command exited with code 2"),
    ]);
    expect(fileOps.referenced).toEqual(["docs/last.md"]);
    expect(fileOps.read).toEqual(["README", "NOTES"]);
    expect(errors.map(e => e.index)).toEqual([5, 7]);
  });

  it("records no file effects for an exit-1 chain: later commands never ran", () => {
    // A non-zero exit means the chain stopped early; the rm/sed may never have
    // executed, so their file effects are unknowable (isError or not).
    const chain = (command: string): LlmMessage[] => [
      makeToolCallMessage("c1", "bash", { command }),
      makeToolResultMessage("c1", undefined, "Command exited with code 1", true),
    ];
    expect(trackFileOps(chain("test -f old.ts && rm old.ts")).deleted).toEqual([]);
    expect(
      trackFileOps(chain("grep -q TODO src/a.ts && sed -i 's/TODO/DONE/' src/a.ts")).modified,
    ).toEqual([]);
  });

  it("detects file modifications", () => {
    const msgs: LlmMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "1",
            name: "write",
            arguments: {
              path: "/tmp/foo.ts",
              content: "export const foo = 1;",
            },
          },
        ],
      },
      { role: "toolResult", toolCallId: "1", content: "written" },
    ];
    const ops = trackFileOps(msgs);
    expect(ops.modified.length).toBe(1);
    expect(ops.modified[0].path).toBe("/tmp/foo.ts");
    expect(ops.read.length).toBe(0);
  });

  it("detects file reads", () => {
    const msgs: LlmMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "1",
            name: "read",
            arguments: { path: "/tmp/bar.ts" },
          },
        ],
      },
      { role: "toolResult", toolCallId: "1", content: "content" },
    ];
    const ops = trackFileOps(msgs);
    expect(ops.read.length).toBe(1);
    expect(ops.read[0]).toBe("/tmp/bar.ts");
  });

  it("does not infer deletion from source prose and lets newer access revive a path", () => {
    const msgs: LlmMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "1",
            name: "delete",
            arguments: { path: "/tmp/bar.ts" },
          },
        ],
      },
      { role: "toolResult", toolCallId: "1", content: "deleted" },
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "2",
            name: "read",
            arguments: { path: "/tmp/bar.ts" },
          },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "2",
        content: "// removed legacy branch, file remains",
      },
    ];
    const ops = trackFileOps(msgs);
    expect(ops.deleted).toEqual([]);
    expect(ops.read).toEqual(["/tmp/bar.ts"]);
  });

  it("classifies payload-carrying path tools as modifications (name-agnostic)", () => {
    // Names are deliberately varied/unknown to prove classification is by
    // argument shape, not name: any tool carrying a path + content payload is
    // a write, including ones this code has never seen.
    const msgs: LlmMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "1",
            name: "patch_file",
            arguments: { path: "/tmp/a.ts", patch: "@@ diff @@" },
          },
          {
            type: "toolCall",
            id: "2",
            name: "create_file",
            arguments: { path: "/tmp/b.ts", content: "b" },
          },
          {
            type: "toolCall",
            id: "3",
            name: "append_file",
            arguments: { path: "/tmp/c.ts", content: "c" },
          },
          {
            type: "toolCall",
            id: "4",
            name: "update_file",
            arguments: { path: "/tmp/d.ts", content: "d" },
          },
          {
            type: "toolCall",
            id: "5",
            name: "hypa_write",
            arguments: { path: "/tmp/e.ts", content: "e" },
          },
          {
            type: "toolCall",
            id: "6",
            name: "totally_unknown_mcp_tool",
            arguments: { path: "/tmp/f.ts", content: "f" },
          },
        ],
      },
      { role: "toolResult", toolCallId: "1", content: "patched" },
      { role: "toolResult", toolCallId: "2", content: "created" },
      { role: "toolResult", toolCallId: "3", content: "appended" },
      { role: "toolResult", toolCallId: "4", content: "updated" },
      { role: "toolResult", toolCallId: "5", content: "written" },
      { role: "toolResult", toolCallId: "6", content: "written" },
    ];
    const ops = trackFileOps(msgs);
    expect(ops.modified.map((f) => f.path).sort()).toEqual([
      "/tmp/a.ts",
      "/tmp/b.ts",
      "/tmp/c.ts",
      "/tmp/d.ts",
      "/tmp/e.ts",
      "/tmp/f.ts",
    ]);
  });

  it("detects MCP edit aliases without treating generic path + text as a write", () => {
    const msgs: LlmMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "1",
            name: "mcp__filesystem__edit_file",
            arguments: { target_file: "/tmp/a.ts", old_str: "a", new_str: "b" },
          },
          {
            type: "toolCall",
            id: "2",
            name: "read_text_file",
            arguments: { absolute_path: "/tmp/b.ts", text: "display mode" },
          },
        ],
      },
      { role: "toolResult", toolCallId: "1", content: "edited" },
      { role: "toolResult", toolCallId: "2", content: "content" },
    ];

    const ops = trackFileOps(msgs);
    expect(ops.modified.map((file) => file.path)).toEqual(["/tmp/a.ts"]);
    expect(ops.read).toEqual(["/tmp/b.ts"]);
  });

  it("ignores no-op edits", () => {
    const msgs: LlmMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "1",
            name: "edit",
            arguments: { path: "/tmp/x.ts", oldText: "a", newText: "b" },
          },
        ],
      },
      { role: "toolResult", toolCallId: "1", content: "applied: 0" },
    ];
    const ops = trackFileOps(msgs);
    expect(ops.modified.length).toBe(0);
  });
});

describe("catalogErrors", () => {
  const run = (id: string, command: string, output: string, isError = false): LlmMessage[] => [
    makeToolCallMessage(id, "bash", { command }),
    makeToolResultMessage(id, undefined, output, isError),
  ];

  const benignExitOne: Array<[string, string, string]> = [
    [
      "git diff --exit-code with clean hunks",
      "git diff --exit-code main -- src/",
      "3c3\n< old\n---\n> new\nCommand exited with code 1",
    ],
    [
      "cd then a no-match count grep that printed its zero",
      'cd /repo/data && grep -c "needle" sessions.jsonl',
      "0\n\n\nCommand exited with code 1",
    ],
    [
      "no-match search over a zero-failed summary",
      "grep failing summary.txt",
      "Tests: 0 failed, 25 passed, 1 skipped\nCommand exited with code 1",
    ],
    [
      "no-match rg over a zero-failures report",
      "rg \\b[1-9]\\ failing report.txt",
      "0 failures, 42 examples, 0 pending\nCommand exited with code 1",
    ],
    [
      "false test condition",
      "test -f /tmp/lock",
      "\nCommand exited with code 1",
    ],
  ];

  it.each(benignExitOne.map(([label, command, output]) => [label, command, output] as const))(
    "does not catalog a benign-terminal exit 1 (%s)",
    (_label, command, output) => {
      // pi marks the non-zero exit as isError on the tool result; both the
      // isError path and the error-pattern scan must agree it is not a failure.
      expect(catalogErrors(run("c1", command, output))).toEqual([]);
      expect(catalogErrors(run("c2", command, output, true))).toEqual([]);
    },
  );

  it("preserves a cd failure whose zero line came from an earlier command", () => {
    const command = "echo 0; cd /dev/null && grep -c x file";
    const body = "0\nbash: cd: /dev/null: Not a directory\nCommand exited with code 1";
    for (const isError of [false, true]) {
      expect(catalogErrors(run("c1", command, body, isError))).toHaveLength(1);
    }
    // A matching retry does not resolve it.
    const errors = catalogErrors([...run("1", command, body, true), ...run("2", command, body, true)]);
    expect(errors.every((error) => !error.resolved)).toBe(true);
  });

  it("preserves a hidden read error redirected to null before a benign terminal", () => {
    const command = "cat missing 2>/dev/null; grep -q missing file";
    for (const isError of [false, true]) {
      expect(catalogErrors(run("c1", command, "\nCommand exited with code 1", isError))).toHaveLength(1);
    }
    const errors = catalogErrors([
      ...run("1", command, "Error: cat failed", true),
      ...run("2", command, "\nCommand exited with code 1", true),
    ]);
    expect(errors.every((error) => !error.resolved)).toBe(true);
  });

  it("never resolves an error through a quiet ;-compound retry", () => {
    const command = "./deploy --quiet; grep -q missing file";
    const errors = catalogErrors([
      ...run("1", command, "Error: deploy failed", true),
      ...run("2", command, "\nCommand exited with code 1", true),
    ]);
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(errors.every((error) => !error.resolved)).toBe(true);
  });

  it("still catalogs a benign-terminal exit 1 whose body carries bare 'failing'", () => {
    const errors = catalogErrors(
      run("c1", "git diff --exit-code main -- src/", "--- a/src/x.ts\n-// failing tests disabled\nCommand exited with code 1", true),
    );
    expect(errors).toHaveLength(1);
    expect(errors[0].resolved).toBe(false);
  });

  it.each([
    ["quiet deploy script", "./deploy --quiet"],
    ["silent python check", "python silent_check.py"],
    ["bare false", "false"],
    ["quiet deploy after tests", "bun test && ./deploy --quiet"],
    ["quiet deploy before a benign terminal", "./deploy --quiet && grep -q missing file"],
    ["quiet deploy behind a cd", "./deploy --quiet && cd . && grep -q missing file"],
    ["env-wrapped quiet deploy before a benign terminal", "env ./deploy --quiet && grep -q missing file"],
    ["substituted quiet deploy in a prefix", "X=$(./deploy --quiet) && grep -q missing file"],
    ["pipefail producer before a matching grep", "set -o pipefail; ./deploy --quiet | grep -q ready"],
    ["unknown cli tool", "agm task set -scope /repo -state working 'note'"],
    ["unknown producer before a matching grep", "./deploy --quiet | grep -q ready"],
    ["failable export predecessor", "export -f nonexistent_function && grep -q missing file"],
    ["failable local predecessor", "local X=1 && grep -q missing file"],
    ["redirect hides a failed cd predecessor", "cd /does-not-exist 2>/dev/null && grep -q missing file"],
    ["input redirect fails before grep", "grep -q needle <missing-file"],
    ["backgrounded search then a failing node", "grep -q pat f & node build.js"],
    ["glued background ampersand", "grep -q pat f& node build.js"],
    ["cd failing at exit 1 (not a directory)", "cd /f-not-dir && grep -q missing file"],
    ["cd failing at exit 1 (too many arguments)", "cd a b && grep -q missing file"],
    ["quiet deploy before a ;-joined benign terminal", "./deploy --quiet; grep -q missing file"],
    ["quiet deploy before an ||-joined benign terminal", "./deploy --quiet || grep -q missing file"],
    ["mutating sed before a zero-count grep", "F=docs/status.md; sed -i 's/a/b/' \"$F\"; grep -c 'x' \"$F\""],
    ["unknown loop body before a benign terminal", "for i in 1 2 3; do bun test t.test.ts 2>&1 | grep -E \"pass|fail\"; done; git diff main... --name-only | grep -i hindsight"],
  ])("still catalogs a quiet exit-1 failure (%s)", (_label, command) => {
    const output = "\nCommand exited with code 1";
    for (const isError of [false, true]) {
      const errors = catalogErrors(run("c1", command, output, isError));
      expect(errors).toHaveLength(1);
      expect(errors[0].resolved).toBe(false);
    }
  });

  it.each([
    ["failing test count", " 9 pass\n 1 fail \nRan 10 tests\nCommand exited with code 1"],
    ["failing test count (vitest)", "Tests  1 failed | 9 passed\nCommand exited with code 1"],
    ["failing test count (mocha)", "  2 passing\n  2 failing\nCommand exited with code 1"],
    ["go test FAIL line", "--- FAIL: TestWindow (0.01s)\nFAIL\nexit status 1\nCommand exited with code 1"],
    ["bare go FAIL line mid-body", "run tests: ok\nFAIL\nCommand exited with code 1"],
    ["TAP not-ok line", "ok 1 setup\nnot ok 2 computes the window\nCommand exited with code 1"],
    ["module-not-found body", 'error: Module not found "minimax-probe.mjs"\nCommand exited with code 1'],
    ["typescript errors", "src/a.ts:1:10: error TS2304: Cannot find name 'x'\nCommand exited with code 1"],
    ["stack trace", "Traceback (most recent call last):\n  File \"x.py\"\nCommand exited with code 1"],
  ])("still catalogs a real failure with exit 1 (%s)", (_label, output) => {
    for (const isError of [false, true]) {
      const errors = catalogErrors(run("c1", "bun test", output, isError));
      expect(errors.length).toBe(1);
      expect(errors[0].resolved).toBe(false);
    }
  });

  it("still catalogs a clean-output exit 2 or higher", () => {
    expect(catalogErrors(run("c1", "ls missing", "ls: cannot access 'missing': No such file or directory\nCommand exited with code 2")).length).toBe(1);
    expect(catalogErrors(run("c2", "tsc", "\nCommand exited with code 2")).length).toBe(1);
  });

  it("catalogs tool errors", () => {
    const msgs: LlmMessage[] = [
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "1", name: "bash", arguments: { cmd: "ls" } },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "1",
        isError: true,
        content: "command not found",
      },
    ];
    const errs = catalogErrors(msgs);
    expect(errs.length).toBe(1);
    expect(errs[0].tool).toBe("bash");
  });

  it("excludes transient provider and invocation diagnostics from continuity errors", () => {
    const messages = [
      "Brave Search API error (429): rate limit exceeded for plan",
      "npm error code ENOLOCK\nnpm error audit This command requires an existing lockfile",
      "Found 2 occurrences of edits[2] in test/a.ts. Each oldText must be unique.",
      "Unknown JSON field: url Available fields: tagName name",
    ];
    for (const [index, content] of messages.entries()) {
      const id = String(index);
      expect(
        catalogErrors([
          {
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id,
                name: "bash",
                arguments: { command: "failing command" },
              },
            ],
          },
          { role: "toolResult", toolCallId: id, isError: true, content },
        ]),
      ).toEqual([]);
    }
    expect(
      catalogErrors([
        {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "real",
              name: "bash",
              arguments: { command: "bun test" },
            },
          ],
        },
        {
          role: "toolResult",
          toolCallId: "real",
          isError: true,
          content: "test failed in auth.ts",
        },
      ]),
    ).toHaveLength(1);
  });

  it("keeps real project test failures that mention HTTP 429 rate limits", () => {
    const errors = catalogErrors([
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "429-test",
            name: "bash",
            arguments: { command: "bun test" },
          },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "429-test",
        isError: true,
        content:
          "FAIL rate limiter returns HTTP 429 when rate limit is exceeded\nExpected: 429\nReceived: 200",
      },
    ]);
    expect(errors).toHaveLength(1);
    expect(errors[0].tool).toBe("bash");
  });

  it("ignores rg/grep exit 1 when every chained command is a search", () => {
    const msgs: LlmMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "1",
            name: "bash",
            arguments: { command: "rg missing src && grep absent README.md" },
          },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "1",
        isError: true,
        content: "(no output)\n\nCommand exited with code 1",
      },
    ];
    expect(catalogErrors(msgs)).toEqual([]);
  });

  it("ignores a successful search whose piped output was truncated and marked as an error", () => {
    const msgs: LlmMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "1",
            name: "bash",
            arguments: { command: "rg runId src | head -n 120" },
          },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "1",
        isError: true,
        content: "src/index.ts:1: runId\n... [truncated 4805 chars] ...",
      },
    ];
    expect(catalogErrors(msgs)).toEqual([]);
  });

  it("does not hide a failing command chained after a search", () => {
    const msgs: LlmMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "1",
            name: "bash",
            arguments: { command: "rg present src && bun test" },
          },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "1",
        isError: true,
        content: "1 test failed\n\nCommand exited with code 1",
      },
    ];
    expect(catalogErrors(msgs)).toHaveLength(1);
  });

  it("does not treat source text mentioning ERROR as a failed command", () => {
    const msgs: LlmMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "1",
            name: "bash",
            arguments: { command: "cat src/status.ts" },
          },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "1",
        content:
          "export const STATUS = {\n  label: 'ERROR: shown when validation fails'\n};",
      },
    ];
    expect(catalogErrors(msgs)).toEqual([]);
  });

  it("detects bash errors in successful results", () => {
    const msgs: LlmMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "1",
            name: "bash",
            arguments: { cmd: "npm test" },
          },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "1",
        content: "test failed with 3 errors",
      },
    ];
    const errs = catalogErrors(msgs);
    expect(errs.length).toBe(1);
    expect(errs[0].message).toContain("test failed");
  });
});

describe("catalogErrors retry resolution (A07)", () => {

  it("does not resolve an error when the retry result text still fails (A07)", () => {
    const failure = "Error: assertion failed\nCommand exited with code 1";
    const errors = catalogErrors([
      makeLlmExec("1"),
      makeLlmResult("1", failure),
      makeLlmExec("2"),
      makeLlmResult("2", failure),
    ]);
    expect(errors).toHaveLength(2);
    expect(errors[0].retryAttempted).toBe(true);
    expect(errors[0].resolved).toBe(false);
    expect(errors[1].resolved).toBe(false);
  });

  it("resolves an error when the matching retry exits 1 clean (isError, no signal)", () => {
    // pi marks every non-zero exit as isError; the retry ends in a no-match
    // count grep whose zero is the expected outcome.
    const command = "grep -c u2192 notes.md";
    const errors = catalogErrors([
      makeLlmExec("1", command),
      makeLlmResult("1", "grep: notes.md: No such file or directory\nCommand exited with code 2", true),
      makeLlmExec("2", command),
      makeLlmResult("2", "0\n\n\nCommand exited with code 1", true),
    ]);
    expect(errors).toHaveLength(1);
    expect(errors[0].retryAttempted).toBe(true);
    expect(errors[0].resolved).toBe(true);
  });

  it("never resolves through a quiet exit-1 retry of an unknown && chain", () => {
    const command = "./deploy --quiet && grep -q missing file";
    const errors = catalogErrors([
      makeLlmExec("1", command),
      makeLlmResult("1", "Error: assertion failed", true),
      makeLlmExec("2", command),
      makeLlmResult("2", "\nCommand exited with code 1", true),
    ]);
    // The retry's own quiet failure is a second error; the original stays open.
    expect(errors).toHaveLength(2);
    expect(errors.every((error) => !error.resolved)).toBe(true);
  });

  it("never resolves through an isError retry that is not a clean command exit", () => {
    const errors = catalogErrors([
      makeLlmExec("1"),
      makeLlmResult("1", "Error: assertion failed", true),
      makeLlmExec("2"),
      makeLlmResult("2", "Command exited with code 2", true),
    ]);
    // The retry's own exit-2 failure is a second error; the original stays open.
    expect(errors).toHaveLength(2);
    expect(errors.every((error) => !error.resolved)).toBe(true);
  });

  it("resolves every related earlier error when a later retry succeeds (A07)", () => {
    const errors = catalogErrors([
      makeLlmExec("1"),
      makeLlmResult("1", "Error: assertion failed", true),
      makeLlmExec("2"),
      makeLlmResult("2", "Error: assertion failed", true),
      makeLlmExec("3"),
      makeLlmResult("3", "3 pass\n0 fail"),
    ]);
    expect(errors).toHaveLength(2);
    expect(errors.map((error) => error.resolved)).toEqual([true, true]);
    expect(errors.map((error) => error.retryAttempted)).toEqual([true, true]);
  });

  it("keeps an unrelated command's success from resolving an error (A07)", () => {
    const errors = catalogErrors([
      makeLlmExec("1", "bun test"),
      makeLlmResult("1", "Error: assertion failed", true),
      makeLlmExec("2", "rg pattern"),
      makeLlmResult("2", "3 matches"),
    ]);
    expect(errors).toHaveLength(1);
    expect(errors[0].resolved).toBe(false);
  });
});

// ── multi_tool_use.parallel wrapper shape ──

const parallel = (id: string, ...uses: [string | undefined, string, object][]): LlmMessage => ({
  role: "assistant",
  content: [
    {
      type: "toolCall",
      id,
      name: "multi_tool_use.parallel",
      arguments: { tool_uses: uses.map(([useId, tool, parameters]) => ({ id: useId, recipient_name: "functions." + tool, parameters })) },
    },
  ],
});

describe("buildToolCallIndex — multi_tool_use.parallel", () => {
  it("uses one exact identity contract for real and synthetic nested calls", () => {
    expect(nestedToolCallId("wrapper", 7, 2, "real-id")).toBe("real-id");
    expect(nestedToolCallId("wrapper", 7, 2)).toBe("wrapper_2");
    expect(nestedToolCallId(undefined, 7, 2)).toBe("mtu_7_2");
  });

  it("flattens nested tool_uses with real ids when present", () => {
    const msgs: LlmMessage[] = [
      parallel("call_mtu_abc", ["call_read1", "read", { path: "/src/a.ts" }], ["call_write1", "write", { path: "/src/b.ts", content: "x" }]),
      { role: "toolResult", toolCallId: "call_read1", content: "a content" },
      { role: "toolResult", toolCallId: "call_write1", content: "written" },
    ];
    const idx = buildToolCallIndex(msgs);
    expect(idx.has("call_read1")).toBe(true);
    expect(idx.has("call_write1")).toBe(true);
    expect(idx.get("call_read1")!.name).toBe("read");
    expect(idx.get("call_write1")!.name).toBe("write");
  });

  it("falls back to synthetic ids when real ids are missing", () => {
    const msgs: LlmMessage[] = [
      parallel("call_mtu_xyz", [undefined, "read", { path: "/src/a.ts" }]),
      { role: "toolResult", toolCallId: "call_mtu_xyz_0", content: "a content" },
    ];
    const idx = buildToolCallIndex(msgs);
    expect(idx.has("call_mtu_xyz_0")).toBe(true);
    expect(idx.get("call_mtu_xyz_0")!.name).toBe("read");
  });

  it("trackFileOps sees flattened multi-tool file ops", () => {
    const msgs: LlmMessage[] = [
      parallel("call_mtu", ["r1", "read", { path: "/src/config.ts" }], ["w1", "write", { path: "/src/out.ts", content: "x" }]),
      { role: "toolResult", toolCallId: "r1", content: "config content" },
      { role: "toolResult", toolCallId: "w1", content: "file written" },
    ];
    const ops = trackFileOps(msgs);
    expect(ops.read).toContain("/src/config.ts");
    expect(ops.modified.map((m) => m.path)).toContain("/src/out.ts");
  });

  it("catalogErrors links multi-tool errors via real ids", () => {
    const msgs: LlmMessage[] = [
      parallel("call_mtu", ["b1", "bash", { cmd: "npm test" }]),
      { role: "toolResult", toolCallId: "b1", content: "FAIL src/auth.test.ts\n  ● login should return token\n    Error: connect ECONNREFUSED" },
    ];
    const errs = catalogErrors(msgs);
    expect(errs.length).toBe(1);
    expect(errs[0].tool).toBe("bash");
  });

  it("does not let a reused nested call id move an earlier failure to a different worktree", () => {
    const errors = catalogErrors([
      parallel("a", ["r", "bash", { command: "bun test", cwd: "/a" }]),
      makeToolResultMessage("r", "bash", "1 fail", true),
      parallel("b", ["r", "bash", { command: "bun test", cwd: "/b" }]),
      makeToolResultMessage("r", "bash", "1 pass"),
    ]);
    expect(errors).toHaveLength(1);
    expect(errors[0].resolved).toBe(false);
  });

  it("detects retry and resolution inside multi_tool_use.parallel", () => {
    const msgs: LlmMessage[] = [
      parallel("call_mtu1", ["b1", "bash", { cmd: "npm test" }]),
      { role: "toolResult", toolCallId: "b1", content: "FAIL src/auth.test.ts\n  ● login should return token\n    Error: connect ECONNREFUSED" },
      parallel("call_mtu2", ["b2", "bash", { cmd: "npm test -- --retry" }]),
      { role: "toolResult", toolCallId: "b2", content: "Tests passing ✓" },
    ];
    const errs = catalogErrors(msgs);
    expect(errs.length).toBe(1);
    expect(errs[0].tool).toBe("bash");
    expect(errs[0].retryAttempted).toBe(true);
    expect(errs[0].resolved).toBe(true);
  });
});

describe("trackFileOps unknown writes", () => {
  const reads = (command: string, output = "done", isError = false) => [
    makeToolCallMessage("r1", "read", { path: "src/a.ts" }), makeToolResultMessage("r1", "read", "old"),
    makeToolCallMessage("w1", "write", { path: "src/b.ts", content: "x" }), makeToolResultMessage("w1", "write", "done"),
    makeToolCallMessage("s1", "bash", { command }), makeToolResultMessage("s1", "bash", output, isError),
  ];

  it("clears tracked reads after a clean git reset --hard, keeping modified, deleted and referenced", () => {
    const msgs = [
      makeToolCallMessage("d1", "bash", { command: "rm gone.ts" }), makeToolResultMessage("d1", "bash", ""),
      ...reads("git reset --hard"),
      makeUserMessage("see src/a.ts"),
    ];
    const ops = trackFileOps(msgs);
    expect(ops.read).toEqual([]);
    expect(ops.modified.map((f) => f.path)).toEqual(["src/b.ts"]);
    expect(ops.deleted).toEqual(["gone.ts"]);
    expect(ops.referenced).toContain("src/a.ts");
  });

  it("keeps reads made after the unknown write", () => {
    const msgs = [...reads("git switch main"), makeToolCallMessage("r2", "read", { path: "src/c.ts" }), makeToolResultMessage("r2", "read", "new")];
    expect(trackFileOps(msgs).read).toEqual(["src/c.ts"]);
  });

  it("clears reads even when the command fails: an earlier command of the chain may have run", () => {
    expect(trackFileOps(reads("git checkout main && bun test", "Command exited with code 1", true)).read).toEqual([]);
    expect(trackFileOps(reads("git pull", "fatal: not a git repository\nCommand exited with code 128")).read).toEqual([]);
  });

  it("still ignores known path writes of a failing command", () => {
    const ops = trackFileOps(reads("rm src/b.ts && bun test", "Command exited with code 1", true));
    expect(ops.read).toEqual(["src/a.ts"]);
    expect(ops.deleted).toEqual([]);
  });

  it("keeps reads across commands that name no write", () => {
    expect(trackFileOps(reads("git status")).read).toEqual(["src/a.ts"]);
  });
});

describe("catalogErrors retry resolution for free-form tools", () => {
  // Tool shapes copied from a real session: the codemode harness takes the
  // script as `code`, and a syntax error comes back as an error result
  // whose text names the error class.
  const fails = (id: string, code: string, message = "SyntaxError: unexpected end of string") => [
    makeToolCallMessage(id, "codemode", { code }),
    makeToolResultMessage(id, undefined, "Script error:\n" + message + "\n    at codemode.js:5:45\n\nNo tool calls were made.", true),
  ];

  it("keeps an error open when a successful script may have done something else", () => {
    const errors = catalogErrors([
      ...fails("1", "text(await tools.bash({ command: \"git status\" })"),
      makeToolCallMessage("2", "codemode", { code: "text(await run(\"git status\"));" }),
      makeToolResultMessage("2", undefined, "Script completed\nWall time 0.0 seconds\nOutput:\nnothing to commit", false),
    ]);
    expect(errors).toHaveLength(1);
    expect(errors[0].resolved).toBe(false);
  });

  it("resolves only the matching script even for errors of the same class", () => {
    const errors = catalogErrors([
      ...fails("1", "text(\"unterminated"),
      ...fails("2", "text(await run(\"git status\"));"),
      makeToolCallMessage("3", "codemode", { code: "text(await run(\"git status\"));" }),
      makeToolResultMessage("3", undefined, "Script completed", false),
    ]);
    expect(errors.map((error) => error.resolved)).toEqual([false, true]);
    expect(errors[1].resolvedAt).toBe(5);
  });

  it("keeps two errors open until a success when the classes differ", () => {
    const errors = catalogErrors([
      ...fails("1", "text(\"unterminated", "SyntaxError: unexpected end of string"),
      ...fails("2", "text(undefinedFn())", "ReferenceError: undefinedFn is not defined"),
    ]);
    expect(errors).toHaveLength(2);
    expect(errors.map((error) => error.resolved)).toEqual([false, false]);
  });

  it("leaves both error classes open on an unrelated success", () => {
    const errors = catalogErrors([
      ...fails("1", "text(\"unterminated", "SyntaxError: unexpected end of string"),
      ...fails("2", "text(undefinedFn())", "ReferenceError: undefinedFn is not defined"),
      makeToolCallMessage("3", "codemode", { code: "text(await run(\"git status\"));" }),
      makeToolResultMessage("3", undefined, "Script completed", false),
    ]);
    expect(errors.map((error) => error.resolved)).toEqual([false, false]);
  });

  it("does not close an error on a success of a different tool", () => {
    const errors = catalogErrors([
      ...fails("1", "text(\"unterminated"),
      makeToolCallMessage("2", "bash", { command: "git status" }),
      makeToolResultMessage("2", undefined, "nothing to commit", false),
    ]);
    expect(errors).toHaveLength(1);
    expect(errors[0].resolved).toBe(false);
  });

  it("never opens a free-form error on failure text inside a successful result", () => {
    // A script that runs a failing test returns a successful tool result; the
    // failure text is data, not a tool-level error, so nothing is catalogued.
    const clean = [
      makeToolCallMessage("1", "codemode", { code: "text(await run(\"bun test\"));" }),
      makeToolResultMessage("1", undefined, "Script completed\nOutput:\nFAIL: parser\n2 fail", false),
    ];
    expect(catalogErrors(clean)).toEqual([]);
  });

  it("keeps the exact command rule for shell tools", () => {
    const errors = catalogErrors([
      makeToolCallMessage("1", "bash", { command: "bun test" }),
      makeToolResultMessage("1", undefined, "1 fail", true),
      makeToolCallMessage("2", "bash", { command: "bun test a.ts" }),
      makeToolResultMessage("2", undefined, "1 pass", false),
    ]);
    expect(errors.map((error) => error.resolved)).toEqual([false]);
  });
});

describe("collectToolEvidence", () => {
  it("is empty for empty messages", () => {
    const evidence = collectToolEvidence([]);
    expect(evidence.fileOps.modified).toEqual([]);
    expect(evidence.fileOps.read).toEqual([]);
    expect(evidence.errors).toEqual([]);
  });

  it("collects file operations and errors of a realistic conversation", () => {
    const msgs: LlmMessage[] = [
      { role: "user", content: "Create a login page" },
      { role: "assistant", content: [{ type: "toolCall", id: "1", name: "write", arguments: { path: "/src/Login.tsx", content: "export default function Login() {}" } }] },
      { role: "toolResult", toolCallId: "1", content: "file written" },
      { role: "assistant", content: [{ type: "toolCall", id: "2", name: "bash", arguments: { cmd: "npm test" } }] },
      { role: "toolResult", toolCallId: "2", content: "test failed" },
    ];
    const evidence = collectToolEvidence(msgs);
    expect(evidence.messages).toBe(msgs);
    expect(evidence.fileOps.modified.map((file) => file.path)).toEqual(["/src/Login.tsx"]);
    expect(evidence.errors.length).toBe(1);
  });
});

describe("isInjectedMessage", () => {
  const injected = [
    '<process_event type="lifecycle" kind="success" process_id="proc_8d36">\nexited 0\n</process_event>',
    '<memory_status backend="hindsight" state="completed">\nSmart Compact: Hindsight completed.\n</memory_status>',
    "Native compaction continuity bridge (preserve these unresolved facts):\n\n## Continuity Ledger\n- Goal: old goal",
    "[agent-mesh] question from peer: Always run make before commit and never skip lint.",
    "**agent-mesh message from tidal-dragon (01a0f215-aaaa)** [58b57d71cc8cbd20] Always run make before commit.",
    "**agent-mesh question from torro-console-developer (01a19264-b386)** [f6a8efcd9c00f536]\n\nShould we avoid the cache?",
  ];

  it.each(injected)("treats harness text as injected: %s", (text) => {
    expect(isHarnessInjectedText(text)).toBe(true);
    expect(isInjectedMessage(msg("user", text))).toBe(true);
  });

  it("keeps a plain user turn and marks any custom message injected", () => {
    expect(isInjectedMessage(msg("user", "Fix the flaky login test in auth.spec.ts"))).toBe(false);
    expect(isInjectedMessage(msg("user", "Fix the flaky login test", { customType: "rules" }))).toBe(true);
  });
});
