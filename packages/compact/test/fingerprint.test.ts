import { describe, it, expect } from "bun:test";
import { makeExtraction } from "./fixtures.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  deriveProjectId,
  deriveProjectIdFromCwd,
} from "../../shared/src/utils/fingerprint.ts";
import { findGitRoot } from "../../shared/src/infra/git.ts";

const TEST_CWD = ""; // empty cwd forces path-based derivation in tests

function posixJoin(...parts: string[]): string {
  return parts.join("/").replace(/\/+/g, "/");
}

const HOME = "/Users/example";
const DEV_ROOT = posixJoin(HOME, "dev");
const AGENT_ROOT = posixJoin(HOME, ".pi", "agent");

const repoPath = (projectRoot: string, ...parts: string[]) =>
  posixJoin(DEV_ROOT, projectRoot, ...parts);
const agentPath = (...parts: string[]) => posixJoin(AGENT_ROOT, ...parts);
const npmCachePath = (...parts: string[]) =>
  posixJoin(HOME, ".npm", "_cacache", ...parts);
const cachePath = (...parts: string[]) => posixJoin(HOME, ".cache", ...parts);

// ── Basic stability ──

describe("deriveProjectId — stability", () => {
  it("returns a stable ID for the same files", () => {
    const ext = makeExtraction({
      modifiedFiles: [
        { path: "src/index.ts", toolCalls: 1, lastModifiedIndex: 1 },
        { path: "src/auth.ts", toolCalls: 2, lastModifiedIndex: 5 },
      ],
    });
    const id1 = deriveProjectId(TEST_CWD, ext);
    const id2 = deriveProjectId(TEST_CWD, ext);
    expect(id1).toBe(id2);
    expect(id1.startsWith("proj-")).toBe(true);
  });

  it("returns unknown for empty extraction", () => {
    expect(deriveProjectId(TEST_CWD, makeExtraction())).toBe("unknown");
  });

  it("is deterministic across calls with same data", () => {
    const ext = makeExtraction({
      readFiles: ["a.ts", "b.ts", "c.ts"],
    });
    const results = Array.from({ length: 10 }, () =>
      deriveProjectId(TEST_CWD, ext),
    );
    expect(new Set(results).size).toBe(1);
  });
});

// ── Cross-project collision regression ──

describe("deriveProjectId — collision resistance", () => {
  it("produces DIFFERENT IDs for different projects (absolute paths)", () => {
    const projectA = makeExtraction({
      modifiedFiles: [
        {
          path: repoPath("workspace-alpha/repo-core", "src/core.ts"),
          toolCalls: 1,
          lastModifiedIndex: 1,
        },
        {
          path: repoPath("workspace-alpha/repo-core", "README.md"),
          toolCalls: 1,
          lastModifiedIndex: 3,
        },
      ],
    });
    const projectB = makeExtraction({
      modifiedFiles: [
        {
          path: repoPath("workspace-beta/repo-agent", "src/tools/index.ts"),
          toolCalls: 1,
          lastModifiedIndex: 1,
        },
        {
          path: repoPath("workspace-beta/repo-agent", "README.md"),
          toolCalls: 1,
          lastModifiedIndex: 2,
        },
      ],
    });
    expect(deriveProjectId(TEST_CWD, projectA)).not.toBe(
      deriveProjectId(TEST_CWD, projectB),
    );
  });

  it("produces DIFFERENT IDs for different projects (relative paths)", () => {
    const projectA = makeExtraction({
      readFiles: [
        "src/core.ts",
        "src/index.ts",
        "src/utils/helpers.ts",
        "README.md",
        "package.json",
      ],
    });
    const projectB = makeExtraction({
      readFiles: [
        "web/src/app.tsx",
        "web/src/routes.ts",
        "extensions/main.js",
        "docs/guide.md",
      ],
    });
    expect(deriveProjectId(TEST_CWD, projectA)).not.toBe(
      deriveProjectId(TEST_CWD, projectB),
    );
  });

  it("does NOT use 'root' or '/Users' as project root (regression)", () => {
    const OLD_ROOT_BUG = "proj-4813494d137e";
    const OLD_USERS_BUG = "proj-a2a0ee2c7174";

    const relativeExt = makeExtraction({
      modifiedFiles: [
        { path: "src/index.ts", toolCalls: 1, lastModifiedIndex: 1 },
        { path: "README.md", toolCalls: 1, lastModifiedIndex: 3 },
      ],
    });
    const absoluteExt = makeExtraction({
      modifiedFiles: [
        {
          path: repoPath("workspace-alpha/repo-core", "src/core.ts"),
          toolCalls: 1,
          lastModifiedIndex: 1,
        },
        {
          path: repoPath("workspace-beta/repo-agent", "README.md"),
          toolCalls: 1,
          lastModifiedIndex: 2,
        },
      ],
    });

    expect(deriveProjectId(TEST_CWD, relativeExt)).not.toBe(OLD_ROOT_BUG);
    expect(deriveProjectId(TEST_CWD, absoluteExt)).not.toBe(OLD_USERS_BUG);
  });
});

// ── Noise path filtering ──

describe("deriveProjectId — noise filtering", () => {
  it("ignores node_modules paths", () => {
    const clean = makeExtraction({
      modifiedFiles: [
        {
          path: repoPath("project-a", "src/main.ts"),
          toolCalls: 1,
          lastModifiedIndex: 1,
        },
        {
          path: repoPath("project-a", "README.md"),
          toolCalls: 1,
          lastModifiedIndex: 2,
        },
      ],
    });
    const withNoise = makeExtraction({
      modifiedFiles: [
        {
          path: repoPath("project-a", "src/main.ts"),
          toolCalls: 1,
          lastModifiedIndex: 1,
        },
        {
          path: repoPath("project-a", "README.md"),
          toolCalls: 1,
          lastModifiedIndex: 2,
        },
      ],
      readFiles: [
        npmCachePath("tmp", "abc.json"),
        "node_modules/lodash/index.js",
      ],
    });
    expect(deriveProjectId(TEST_CWD, clean)).toBe(
      deriveProjectId(TEST_CWD, withNoise),
    );
  });

  it("ignores .pi/agent infrastructure paths", () => {
    const clean = makeExtraction({
      readFiles: ["src/core.ts", "src/utils/helpers.ts", "package.json"],
    });
    const withPiNoise = makeExtraction({
      readFiles: [
        "src/core.ts",
        "src/utils/helpers.ts",
        "package.json",
        agentPath("npm", "node_modules", "pi-smart-compact", "package.json"),
        agentPath("settings.json"),
      ],
    });
    expect(deriveProjectId(TEST_CWD, clean)).toBe(
      deriveProjectId(TEST_CWD, withPiNoise),
    );
  });

  it("returns 'unknown' when all paths are noise", () => {
    const noiseOnly = makeExtraction({
      readFiles: ["node_modules/react/index.js", cachePath("something.json")],
    });
    expect(deriveProjectId(TEST_CWD, noiseOnly)).toBe("unknown");
  });
});

// ── Absolute path deep ancestor ──

describe("deriveProjectId — absolute path resolution", () => {
  it("finds the correct deep project root for a single project", () => {
    const ext = makeExtraction({
      modifiedFiles: [
        {
          path: repoPath("myproject", "src/a.ts"),
          toolCalls: 1,
          lastModifiedIndex: 1,
        },
        {
          path: repoPath("myproject", "src/b.ts"),
          toolCalls: 1,
          lastModifiedIndex: 2,
        },
        {
          path: repoPath("myproject", "package.json"),
          toolCalls: 1,
          lastModifiedIndex: 3,
        },
      ],
    });
    const id1 = deriveProjectId(TEST_CWD, ext);

    const ext2 = makeExtraction({
      ...ext,
      readFiles: [repoPath("myproject", "README.md")],
    });
    expect(deriveProjectId(TEST_CWD, ext2)).toBe(id1);
  });

  it("does not collide when one project dominates with modifications", () => {
    const primary = makeExtraction({
      modifiedFiles: [
        {
          path: repoPath("project-x", "src/main.ts"),
          toolCalls: 3,
          lastModifiedIndex: 5,
        },
        {
          path: repoPath("project-x", "src/util.ts"),
          toolCalls: 2,
          lastModifiedIndex: 8,
        },
        {
          path: repoPath("project-x", "test/main.test.ts"),
          toolCalls: 1,
          lastModifiedIndex: 10,
        },
      ],
      readFiles: [repoPath("project-y", "README.md")],
    });
    const otherProject = makeExtraction({
      modifiedFiles: [
        {
          path: repoPath("project-y", "src/index.ts"),
          toolCalls: 1,
          lastModifiedIndex: 1,
        },
        {
          path: repoPath("project-y", "README.md"),
          toolCalls: 1,
          lastModifiedIndex: 2,
        },
      ],
    });
    expect(deriveProjectId(TEST_CWD, primary)).not.toBe(
      deriveProjectId(TEST_CWD, otherProject),
    );
  });
});

// ── Git-root based projectId ──

describe("deriveProjectId — cwd/git-root priority", () => {
  it("fails closed for missing cwd, HOME, and filesystem root", () => {
    expect(deriveProjectIdFromCwd(undefined as never)).toBeNull();
    expect(deriveProjectIdFromCwd(process.env.HOME!)).toBeNull();
    expect(deriveProjectIdFromCwd(path.parse(process.cwd()).root)).toBeNull();
  });

  it("does not derive a project id from files or session when cwd is HOME or the root", () => {
    const ext = makeExtraction({
      modifiedFiles: [{ path: "/work/proj/a.ts", toolCalls: 1, lastModifiedIndex: 1 }],
      readFiles: ["/work/proj/b.ts", "/work/proj/c.ts"],
    });
    for (const cwd of [process.env.HOME!, path.parse(process.cwd()).root]) {
      expect(deriveProjectId(cwd, ext, "sess-1")).toBe("unknown");
    }
  });

  it("fails closed for the OS home when HOME is unavailable", () => {
    const previousHome = process.env.HOME;
    const previousUserProfile = process.env.USERPROFILE;
    delete process.env.HOME;
    delete process.env.USERPROFILE;
    try {
      expect(deriveProjectIdFromCwd(os.homedir())).toBeNull();
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
    }
  });

  it("rejects HOME aliases and a dotfiles git root but keeps nested repositories", () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "psc-dotfiles-"));
    const home = path.join(temp, "home");
    const alias = path.join(temp, "alias");
    const previous = process.env.HOME;
    try {
      fs.mkdirSync(home);
      fs.symlinkSync(home, alias, "junction");
      process.env.HOME = alias;
      expect(deriveProjectIdFromCwd(home)).toBeNull();
      expect(Bun.spawnSync(["git", "init", "--quiet", home]).exitCode).toBe(0);
      for (const name of ["apples", "pears"]) {
        const cwd = path.join(home, name);
        fs.mkdirSync(cwd);
        expect(deriveProjectIdFromCwd(cwd)).toBeNull();
        expect(deriveProjectId(cwd, makeExtraction(), "session")).toBe("unknown");
      }
      const nested = path.join(home, "owned");
      expect(Bun.spawnSync(["git", "init", "--quiet", nested]).exitCode).toBe(0);
      expect(deriveProjectIdFromCwd(nested)).not.toBeNull();
      expect(deriveProjectIdFromCwd(path.join(alias, "owned"))).toBe(deriveProjectIdFromCwd(nested));
    } finally {
      process.env.HOME = previous;
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("preserves repository cwd parity", () => {
    const rootId = deriveProjectIdFromCwd(process.cwd());
    const subdirectory = path.join(process.cwd(), "src");
    expect(rootId).not.toBeNull();
    if (!rootId) throw new Error("expected project id for repository cwd");
    expect(deriveProjectIdFromCwd(subdirectory)).toBe(rootId);
    expect(deriveProjectId(process.cwd(), makeExtraction())).toBe(rootId);
    expect(deriveProjectId(subdirectory, makeExtraction())).toBe(rootId);
  });

  it("finds the real git root for the current directory", () => {
    const root = findGitRoot(process.cwd());
    expect(root).not.toBeNull();
    expect(typeof root).toBe("string");
    expect(root!.length).toBeGreaterThan(0);
  });

  it("prefers cwd/git-root over extraction paths", () => {
    // Even with no file operations, a valid cwd should produce a stable projectId
    const emptyExt = makeExtraction();
    const idFromCwd = deriveProjectId(process.cwd(), emptyExt);
    expect(idFromCwd).not.toBe("unknown");
    expect(idFromCwd.startsWith("proj-")).toBe(true);
  });

  it("produces the same id for the same cwd regardless of extraction noise", () => {
    const id1 = deriveProjectId(
      process.cwd(),
      makeExtraction({ readFiles: ["a.ts"] }),
    );
    const id2 = deriveProjectId(
      process.cwd(),
      makeExtraction({ readFiles: ["b.ts", "c.ts"] }),
    );
    // Same cwd → same projectId (git-root or cwd hash)
    expect(id1).toBe(id2);
  });
});
