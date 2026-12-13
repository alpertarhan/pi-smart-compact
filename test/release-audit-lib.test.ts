import { describe, expect, it } from "bun:test";
import { PACKAGE_SPECS, coInstallProblems, engineProblems, packProblems } from "../scripts/release-audit-lib.ts";

const sessionFiles = [
  "package/package.json", "package/dist/extension.js", "package/README.md", "package/LICENSE", "package/CHANGELOG.md",
  "package/assets/skills/context-management/SKILL.md",
  "package/dist/packages/session/src/extension.d.ts", "package/dist/packages/shared/src/constants.d.ts",
];

describe("release audit pack contents", () => {
  it("accepts the expected session pack", () => {
    expect(packProblems(PACKAGE_SPECS.session, sessionFiles)).toEqual([]);
  });

  it("flags missing, extra and source files in a standalone pack", () => {
    const problems = packProblems(PACKAGE_SPECS.session, [
      ...sessionFiles.filter(file => !file.endsWith("LICENSE")),
      "package/dist/extension.ts", "package/dist/other.js", "package/dist/packages/compact/src/index.d.ts",
      "package/packages/shared/src/constants.ts", "package/node_modules/x/index.js", "package/notes.md",
    ]);
    const text = problems.join("\n");
    for (const needle of ["missing package/LICENSE", "dist/extension.ts", "dist/other.js", "dist/packages/compact", "package/packages/shared/src/constants.ts", "node_modules", "package/notes.md"]) {
      expect(text).toContain(needle);
    }
  });

  it("requires the worker beside the memory entry", () => {
    const files = ["package/package.json", "package/dist/extension.js", "package/README.md", "package/LICENSE", "package/CHANGELOG.md"];
    expect(packProblems(PACKAGE_SPECS.memory, files).join("\n")).toContain("missing package/dist/mnemopi-worker.js");
  });
});

describe("release audit engine marker", () => {
  const bundle = 'x={engine:"block/1"};';
  it("accepts a bundle that names the block engine and nothing of the removed one", () => {
    expect(engineProblems(bundle)).toEqual([]);
  });

  it("flags a missing engine id", () => {
    expect(engineProblems("x={};").join("\n")).toContain("block/1");
  });

  it.each([
    "SMART_COMPACT_" + "ENGINE",
    "Previously tracked " + "goal: ",
    "You are a conversation analyst. You have deterministic extraction data and can query the raw conversation using tools.",
    "Merge these topic summaries into ONE coherent summary.",
  ])("flags removed engine text %#", text => {
    expect(engineProblems(bundle + JSON.stringify(text + " rest")).join("\n")).toContain("still contains");
  });
});

const alone = {
  "pi-smart-compact": ["pi.registerTool(smart_navigation)", "pi.registerTool(smart_recall)", "pi.registerCommand(smart-compact,object)", "pi.on(turn_end,function)", "pi.on(session_start,function)", "pi.on(session_start,function)"],
  "pi-smart-session": ["pi.registerTool(smart_navigation)", "pi.on(turn_end,function)", "pi.on(session_start,function)"],
  "pi-smart-memory": ["pi.registerTool(smart_recall)", "pi.on(session_start,function)"],
};

describe("release audit co-install", () => {
  it("accepts a root first and a denied standalone", () => {
    expect(coInstallProblems(["pi-smart-compact", "pi-smart-session"], [alone["pi-smart-compact"], []], alone)).toEqual([]);
  });

  it("accepts two standalones whose handlers add up", () => {
    expect(coInstallProblems(["pi-smart-session", "pi-smart-memory"], [alone["pi-smart-session"], alone["pi-smart-memory"]], alone)).toEqual([]);
  });

  it("flags a tool or command registered twice", () => {
    const problems = coInstallProblems(["pi-smart-compact", "pi-smart-session"], [alone["pi-smart-compact"], ["pi.registerTool(smart_navigation)"]], alone);
    expect(problems.join("\n")).toContain("smart_navigation registered 2 times");
  });

  it("flags a duplicate handler beyond the single-install set", () => {
    const problems = coInstallProblems(["pi-smart-compact", "pi-smart-session"], [alone["pi-smart-compact"], ["pi.on(turn_end,function)"]], alone);
    expect(problems.join("\n")).toContain("turn_end");
  });
});
