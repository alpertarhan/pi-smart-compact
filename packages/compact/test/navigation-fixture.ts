import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { NAVIGATION_TOOL_NAME } from "../../shared/src/app/navigation-data.ts";

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

export function anchorCall(id: string, name: string, toolName = NAVIGATION_TOOL_NAME): AssistantMessage {
  return {
    role: "assistant", content: [{ type: "toolCall", id, name: toolName, arguments: { action: "anchor", name, summary: "s" } }],
    api: "anthropic-messages", provider: "anthropic", model: "test", stopReason: "toolUse", timestamp: 1, usage,
  };
}

/** Anchor the way the tool records it: targetId is the leaf at execute() time, i.e. the toolCall. */
export function addAnchor(sm: SessionManager, name: string, summary: string, opts: { toolName?: string; argName?: string; resultCallId?: string } = {}) {
  const callId = `call-${name}`;
  const call = sm.appendMessage(anchorCall(callId, opts.argName ?? name, opts.toolName));
  const result = sm.appendMessage({
    role: "toolResult", toolCallId: opts.resultCallId ?? callId, toolName: opts.toolName ?? NAVIGATION_TOOL_NAME,
    content: [{ type: "text", text: summary }], isError: false, timestamp: 2,
    details: { anchor: { name, targetId: call, summary } },
  });
  return { call, result };
}

/** Persist a real session with anchors stamped at the given times; returns the file. */
export function writeSession(root: string, subdir: string, cwd: string, anchors: Array<[name: string, summary: string, at: string]>, mtime: number): string {
  const dir = path.join(root, subdir);
  fs.mkdirSync(dir, { recursive: true });
  const sm = SessionManager.inMemory(cwd);
  sm.appendMessage({ role: "user", content: "start", timestamp: 1 });
  const times = new Map<string, string>();
  for (const [name, summary, at] of anchors) times.set(addAnchor(sm, name, summary).result, at);
  const lines = [sm.getHeader(), ...sm.getEntries().map(e => ({ ...e, timestamp: times.get(e.id) ?? e.timestamp }))];
  const file = path.join(dir, `${sm.getSessionId()}.jsonl`);
  fs.writeFileSync(file, lines.map(line => JSON.stringify(line)).join("\n") + "\n");
  fs.utimesSync(file, mtime, mtime);
  return file;
}
