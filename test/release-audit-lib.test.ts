import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import { join, resolve } from "node:path";
import { PACKAGE_SPECS, WORKER_SRC, coInstallProblems, engineProblems, packProblems, surfaceProblems, workerBuildArgs } from "../scripts/release-audit-lib.ts";
import { FORBIDDEN_MODULES, moduleList } from "../scripts/check-standalone.ts";

const repo = resolve(import.meta.dir, "..");

const rootFiles = [
  "package/package.json", "package/dist/index.js", "package/dist/src/index.d.ts", "package/dist/rtk.js", "package/dist/src/rtk.d.ts",
  "package/README.md", "package/CHANGELOG.md", "package/LICENSE", "package/SECURITY.md", "package/SUPPORT.md",
  "package/assets/skills/context-management/SKILL.md",
];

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

describe("release audit root pack", () => {
  it("ships no Mnemopi worker and declares no optional components", () => {
    expect(PACKAGE_SPECS.root.runtimeJs).toEqual(["package/dist/index.js", "package/dist/rtk.js"]);
    expect(PACKAGE_SPECS.root.optionalPeers).toEqual([]);
    expect(PACKAGE_SPECS.root.mnemopi).toBe(false);
    expect(packProblems(PACKAGE_SPECS.root, rootFiles)).toEqual([]);
  });

  it("flags a worker in the root pack", () => {
    expect(packProblems(PACKAGE_SPECS.root, [...rootFiles, "package/dist/mnemopi-worker.js"]).join("\n")).toContain("mnemopi-worker.js");
  });

  it("accepts the declaration files shipped beside the root runtime", () => {
    expect(packProblems(PACKAGE_SPECS.root, [
      ...rootFiles, "package/dist/packages/compact/src/index.d.ts", "package/dist/packages/shared/src/constants.d.ts",
    ])).toEqual([]);
  });

  it("flags non-code files in the root dist", () => {
    const text = packProblems(PACKAGE_SPECS.root, [...rootFiles, "package/dist/notes.md", "package/dist/index.js.bak"]).join("\n");
    expect(text).toContain("dist/notes.md");
    expect(text).toContain("dist/index.js.bak");
  });
});

describe("release audit surfaces", () => {
  const root = ["pi.registerTool(smart_compact)", "pi.registerTool(smart_context)", "pi.registerTool(smart_tools)", "pi.registerCommand(smart-compact,object)", "pi.registerMessageRenderer(smart-context-anchor,function)", "pi.on(turn_end,function)"];

  it("accepts the exact root, session and memory surfaces", () => {
    expect(surfaceProblems("root", root)).toEqual([]);
    expect(surfaceProblems("session", ["pi.registerTool(smart_navigation)", "pi.registerCommand(smart-session,object)"])).toEqual([]);
    expect(surfaceProblems("memory", ["pi.registerTool(smart_recall)", "pi.registerTool(smart_save_memory)"])).toEqual([]);
  });

  it("requires smart_tools registration even though eager mode hides it", () => {
    expect(surfaceProblems("root", root.filter(call => !call.includes("smart_tools"))).join("\n")).toContain("must register tool smart_tools");
  });

  it("flags another package's tool or command in the root", () => {
    const text = surfaceProblems("root", [...root, "pi.registerTool(smart_navigation)", "pi.registerTool(smart_recall)", "pi.registerCommand(smart-session,object)"]).join("\n");
    for (const needle of ["smart_navigation", "smart_recall", "smart-session"]) expect(text).toContain(needle);
  });

  it("flags a missing or extra surface in a standalone", () => {
    expect(surfaceProblems("session", ["pi.registerTool(smart_navigation)"]).join("\n")).toContain("smart-session");
    expect(surfaceProblems("memory", ["pi.registerTool(smart_recall)"]).join("\n")).toContain("smart_save_memory");
    expect(surfaceProblems("memory", ["pi.registerTool(smart_recall)", "pi.registerTool(smart_save_memory)", "pi.registerCommand(smart-compact,object)"]).join("\n")).toContain("smart-compact");
  });
});

describe("release audit module ownership", () => {
  it("keeps session and memory modules out of the root bundle", async () => {
    const modules = await moduleList("root");
    expect(modules).toContain("src/index.ts");
    expect(modules.filter(path => FORBIDDEN_MODULES.root!.test(path))).toEqual([]);
  });
});

describe("memory worker packaging", () => {
  it("runs from a tree whose only resolvable package is Mnemopi, with TypeBox bundled", () => {
    const dir = mkdtempSync(join(os.tmpdir(), "psc-worker-"));
    try {
      const outfile = join(dir, "dist", "mnemopi-worker.js");
      const build = Bun.spawnSync(["bun", "build", ...workerBuildArgs(outfile)], { cwd: repo, stdout: "pipe", stderr: "pipe" });
      expect(build.stderr.toString()).not.toContain("error");
      expect(build.exitCode).toBe(0);
      // Only the engine is linked in, like a Pi install root without the host's typebox alias.
      mkdirSync(join(dir, "node_modules", "@oh-my-pi"), { recursive: true });
      symlinkSync(join(repo, "node_modules", "@oh-my-pi", "pi-mnemopi"), join(dir, "node_modules", "@oh-my-pi", "pi-mnemopi"), "dir");
      const call = (request: object) => {
        const run = Bun.spawnSync(["bun", "--no-install", outfile], {
          cwd: dir, stdin: new TextEncoder().encode(JSON.stringify(request)), stdout: "pipe", stderr: "pipe",
          env: { ...process.env, HOME: dir },
        });
        expect(run.stderr.toString()).not.toContain("Cannot find module");
        const lines = run.stdout.toString().trim().split("\n");
        return JSON.parse(lines[lines.length - 1]!) as { state: string; facts?: Array<{ memoryId: string }> };
      };
      const target = { dbPath: join(dir, "store", "m.sqlite"), projectId: "p1" };
      expect(call({ ...target, operation: "save", memoryId: "m1", kind: "decision", title: "t", content: "Violet quartz worker fact", relatedPaths: [] }).state).toBe("saved");
      const recalled = call({ ...target, operation: "recall", query: "violet quartz", limit: 5 });
      expect(recalled.facts?.map(fact => fact.memoryId)).toEqual(["m1"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("builds from the memory worker source", () => {
    expect(WORKER_SRC).toBe("./packages/memory/src/app/mnemopi-worker.ts");
  });
});

const alone = {
  "pi-smart-compact": ["pi.registerTool(smart_compact)", "pi.registerCommand(smart-compact,object)", "pi.on(turn_end,function)", "pi.on(session_start,function)", "pi.on(session_start,function)"],
  "pi-smart-session": ["pi.registerTool(smart_navigation)", "pi.registerCommand(smart-session,object)", "pi.on(turn_end,function)", "pi.on(session_start,function)"],
  "pi-smart-memory": ["pi.registerTool(smart_recall)", "pi.registerTool(smart_save_memory)", "pi.on(session_start,function)"],
};

describe("release audit co-install", () => {
  it("accepts every package registering its own set whatever the order", () => {
    expect(coInstallProblems(["pi-smart-compact", "pi-smart-session"], [alone["pi-smart-compact"], alone["pi-smart-session"]], alone)).toEqual([]);
    expect(coInstallProblems(["pi-smart-memory", "pi-smart-session", "pi-smart-compact"], [alone["pi-smart-memory"], alone["pi-smart-session"], alone["pi-smart-compact"]], alone)).toEqual([]);
  });

  it("flags a package that registers nothing because an earlier one took the surface", () => {
    const problems = coInstallProblems(["pi-smart-compact", "pi-smart-session"], [alone["pi-smart-compact"], []], alone);
    expect(problems.join("\n")).toContain("pi-smart-session");
  });

  it("flags a tool or command registered twice", () => {
    const problems = coInstallProblems(["pi-smart-session", "pi-smart-compact"], [alone["pi-smart-session"], [...alone["pi-smart-compact"], "pi.registerTool(smart_navigation)"]], alone);
    expect(problems.join("\n")).toContain("smart_navigation registered 2 times");
  });

  it("flags a duplicate renderer", () => {
    const renderer = "pi.registerMessageRenderer(smart-context-anchor,function)";
    const both = { ...alone, "pi-smart-compact": [...alone["pi-smart-compact"], renderer], "pi-smart-session": [...alone["pi-smart-session"], renderer] };
    const problems = coInstallProblems(["pi-smart-compact", "pi-smart-session"], [both["pi-smart-compact"], both["pi-smart-session"]], both);
    expect(problems.join("\n")).toContain("smart-context-anchor registered 2 times");
  });

  it("flags handlers that differ from the sum of the single installs", () => {
    const problems = coInstallProblems(["pi-smart-memory", "pi-smart-session"], [alone["pi-smart-memory"], alone["pi-smart-session"].filter(call => call !== "pi.on(turn_end,function)")], alone);
    expect(problems.join("\n")).toContain("pi-smart-session");
  });
});
