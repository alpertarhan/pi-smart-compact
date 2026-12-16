import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SessionManager, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { captureContextTool, fakePi } from "./helpers/fake-pi.ts";
import { writeSession } from "../packages/compact/test/navigation-fixture.ts";
import { DEFAULT_CONFIG } from "../packages/shared/src/constants.ts";
import { NAVIGATION_TOOL_NAME } from "../packages/shared/src/app/navigation-data.ts";
import { registerNavigation } from "../packages/session/src/app/register-navigation.ts";

const temps: string[] = [];
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
afterEach(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Registered smart_navigation over a real active session file plus older sessions of the same project. */
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nav-recall-regression-"));
  temps.push(root);
  // sessionsDir() reads the agent dir at call time; point it at the synthetic root.
  process.env.PI_CODING_AGENT_DIR = root;
  const sessions = path.join(root, "sessions");
  const project = path.join(root, "project");
  fs.mkdirSync(project, { recursive: true });

  writeSession(sessions, "--old-a--", project, [["old-a1", "earlier work a1", "2026-01-01T00:00:00.000Z"], ["old-a2", "earlier work a2", "2026-01-02T00:00:00.000Z"]], 100);
  writeSession(sessions, "--old-b--", project, [["old-b1", "earlier work b1", "2026-01-03T00:00:00.000Z"], ["old-b2", "earlier work b2", "2026-01-04T00:00:00.000Z"], ["old-b3", "earlier work b3", "2026-01-05T00:00:00.000Z"]], 200);
  const activeFile = writeSession(sessions, "--active--", project, [["active-1", "current work 1", "2026-12-01T00:00:00.000Z"], ["active-2", "current work 2", "2026-12-02T00:00:00.000Z"], ["active-3", "current work 3", "2026-12-03T00:00:00.000Z"]], 300);
  const active = SessionManager.open(activeFile, path.dirname(activeFile));

  const { pi, tools } = fakePi({ active: [NAVIGATION_TOOL_NAME] });
  const navigation = registerNavigation(pi, { config: () => ({ ...DEFAULT_CONFIG }) });
  const tool = captureContextTool(tools, NAVIGATION_TOOL_NAME);
  const ctx = { cwd: project, sessionManager: active } as unknown as ExtensionCommandContext;
  const run = (params: Record<string, unknown>) => tool.execute("call-1", params, undefined, undefined, ctx);
  return { navigation, ctx, run };
}

function pageOf(result: { content: Array<{ text: string }> }) {
  const line = result.content[0]!.text.split("\n").find(l => l.startsWith('{"anchors"'));
  return JSON.parse(line!) as { anchors: Array<{ data: { name: string } }>; total: number; nextOffset: number | null };
}
const names = (page: { anchors: Array<{ data: { name: string } }> }) => page.anchors.map(a => a.data.name);

it("recall pages over previous sessions only; the active session consumes no total, offset or limit", async () => {
  const { run } = setup();

  const first = pageOf(await run({ action: "recall", limit: 2, offset: 0 }));
  expect(names(first)).toEqual(["old-b3", "old-b2"]);
  expect(first.total).toBe(5);
  expect(first.nextOffset).toBe(2);

  const second = pageOf(await run({ action: "recall", limit: 2, offset: 2 }));
  expect(names(second)).toEqual(["old-b1", "old-a2"]);
  expect(second.nextOffset).toBe(4);

  const whole = pageOf(await run({ action: "recall" }));
  expect(whole.total).toBe(5);
  expect(names(whole)).toEqual(["old-b3", "old-b2", "old-b1", "old-a2", "old-a1"]);
  expect(whole.nextOffset).toBeNull();
});

it("view still lists the current session's anchors", async () => {
  const { run } = setup();
  const view = pageOf(await run({ action: "view" }));
  expect(view.total).toBe(3);
  expect(names(view)).toEqual(["active-3", "active-2", "active-1"]);
});

it("the TUI project search keeps its existing cross-session results", async () => {
  const { navigation, ctx } = setup();
  const page = await navigation.panel(ctx).recall({ scope: "cwd", limit: 100, offset: 0 });
  expect(page.total).toBe(8);
  expect(names(page)).toEqual(["active-3", "active-2", "active-1", "old-b3", "old-b2", "old-b1", "old-a2", "old-a1"]);
});
