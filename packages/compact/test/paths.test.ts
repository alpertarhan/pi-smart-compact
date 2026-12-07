/// <reference types="bun" />

import { describe, it, expect, afterEach } from "bun:test";
import os from "node:os";
import path from "node:path";
import { piAgentDir, home } from "../../shared/src/infra/paths.ts";

// paths.ts reads HOME at call time (module doc), so mutating env here is safe.
const REAL_HOME = process.env.HOME;
const REAL_USERPROFILE = process.env.USERPROFILE;
const REAL_AGENT_DIR = process.env.PI_CODING_AGENT_DIR;
afterEach(() => {
  if (REAL_AGENT_DIR === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = REAL_AGENT_DIR;
  if (REAL_HOME === undefined) delete process.env.HOME;
  else process.env.HOME = REAL_HOME;
  if (REAL_USERPROFILE === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = REAL_USERPROFILE;
});

describe("PI_CODING_AGENT_DIR", () => {
  it("overrides the agent directory, as the pi host does", () => {
    process.env.HOME = "/tmp/sc-path-test-home";
    process.env.PI_CODING_AGENT_DIR = "/tmp/sc-agent-dir";
    expect(piAgentDir()).toBe("/tmp/sc-agent-dir");
  });

  it("expands a leading tilde against the home directory", () => {
    process.env.HOME = "/tmp/sc-path-test-home";
    process.env.PI_CODING_AGENT_DIR = "~/custom-agent";
    expect(piAgentDir()).toBe(path.join("/tmp/sc-path-test-home", "custom-agent"));
  });
});

describe("home resolution fallback", () => {
  it("falls back to os.homedir() when environment homes are unavailable", () => {
    delete process.env.HOME;
    delete process.env.USERPROFILE;
    expect(home()).toBe(os.homedir());
    expect(piAgentDir()).toBe(path.join(os.homedir(), ".pi", "agent"));
  });

  it("uses USERPROFILE when HOME is blank", () => {
    process.env.HOME = " ";
    process.env.USERPROFILE = "C:\\Users\\example";
    expect(home()).toBe("C:\\Users\\example");
  });

  it("prefers HOME when set (test overrides keep working)", () => {
    process.env.HOME = "/tmp/sc-path-test-home";
    expect(piAgentDir()).toBe(
      path.join("/tmp/sc-path-test-home", ".pi", "agent"),
    );
  });
});
