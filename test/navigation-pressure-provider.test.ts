import { expect, it } from "bun:test";
import { DEFAULT_CONFIG } from "../packages/shared/src/constants.ts";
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
  const cfg = { ...DEFAULT_CONFIG, contextNavigationEnabled: true, toolLoading: "on", requireApproval: true, contextPressureOnly: true, ...extra } as any;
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
