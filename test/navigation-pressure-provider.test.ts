import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it } from "bun:test";
import { DEFAULT_CONFIG } from "../packages/shared/src/constants.ts";
import { ANCHOR_CUSTOM_TYPE } from "../packages/shared/src/app/navigation-data.ts";
import { registerNavigation } from "../packages/session/src/app/register-navigation.ts";

function harness(provider?: (ctx: any) => any, extra = {}) {
  const handlers = new Map<string, any>();
  let tool: any;
  const status: Array<string | undefined> = [];
  const pi = {
    registerTool: (t: any) => { tool = t; },
    getActiveTools: () => ["smart_navigation"],
    on: (name: string, handler: any) => handlers.set(name, handler),
  } as any;
  const cfg = { ...DEFAULT_CONFIG, contextNavigationEnabled: true, toolLoading: "on", requireApproval: true, ...extra } as any;
  registerNavigation(pi, { config: () => cfg, contextPressure: provider });
  const ctx = {
    hasUI: true, ui: { setStatus: (_k: string, text?: string) => status.push(text) },
    sessionManager: { getBranch: () => [] },
  } as any;
  return { handlers, status, ctx, tool: () => tool };
}

it("shows the pressure badge from the injected provider", () => {
  const h = harness(() => ({ percent: 91.2, cleanup: true, compaction: true }));
  h.handlers.get("context")({}, h.ctx);
  expect(h.status.at(-1)).toBe("ctx 91% · compaction due");
});

it("omits the pressure badge when no provider is injected", () => {
  const h = harness();
  h.handlers.get("context")({}, h.ctx);
  expect(h.status.at(-1)).toBeUndefined();
});

it("omits the badge when the provider reports no pressure", () => {
  const h = harness(() => undefined);
  h.handlers.get("context")({}, h.ctx);
  expect(h.status.at(-1)).toBeUndefined();
});

it("treats absent pressure as unavailable: a headless early anchor still needs host confirmation", async () => {
  const h = harness();
  const run = h.tool().execute("c1", { action: "anchor", name: "x", summary: "y" }, undefined, undefined, { ...h.ctx, hasUI: false });
  await expect(run).rejects.toThrow("No context pressure (or usage is unavailable)");
});

it("keeps the agent's recall inside the current project even when it asks for scope all", async () => {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "nav-agent-"));
  const saved = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    for (const [dir, cwd, name] of [["here", "/work/here", "mine"], ["other", "/work/other", "secret"]]) {
      const file = path.join(agentDir, "sessions", "--" + dir + "--", dir + ".jsonl");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const header = { type: "session", version: 3, id: dir, timestamp: "2026-01-01T00:00:00.000Z", cwd };
      const anchor = { type: "custom_message", id: dir + "-a", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", customType: ANCHOR_CUSTOM_TYPE, content: name, display: false, details: { anchor: { name, targetId: "t", summary: name } } };
      fs.writeFileSync(file, [header, anchor].map(line => JSON.stringify(line)).join("\n") + "\n");
    }
    const h = harness(undefined, { contextRecallEnabled: true });
    const result = await h.tool().execute("c1", { action: "recall", scope: "all" }, undefined, undefined, { ...h.ctx, cwd: "/work/here" });
    const text = result.content[0].text as string;
    expect(text).toContain("mine");
    expect(text).not.toContain("secret");
  } finally {
    if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = saved;
    fs.rmSync(agentDir, { recursive: true, force: true });
  }
});
