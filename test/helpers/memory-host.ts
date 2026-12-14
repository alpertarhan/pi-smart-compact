import { createEventBus, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import smartCompactExtension from "../../src/index.ts";
import memoryExtension from "../../packages/memory/src/extension.ts";
import sessionExtension from "../../packages/session/src/extension.ts";

/** In-process pi host double: records registered tools and handlers; implements only the APIs the memory tools use. */
export function registerHost(options: { active?: string[]; activateRegistered?: boolean; codemode?: "on" | "only"; packages?: ("compact" | "session" | "memory")[] } = {}) {
  const tools = new Map<string, any>();
  const active = new Set<string>(options.active ?? []);
  const handlers = new Map<string, Array<(...args: any[]) => unknown>>();
  const pi = {
    events: createEventBus(),
    registerCommand: () => { },
    registerTool: (definition: any) => {
      tools.set(definition.name, definition);
      if (options.activateRegistered) active.add(definition.name);
    },
    on: (event: string, handler: (...args: any[]) => unknown) => {
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    getSettings: () => ({ codemode: { mode: options.codemode } }),
    getActiveTools: () => [...active],
    setActiveTools: (names: string[]) => {
      active.clear();
      for (const name of names) active.add(name);
    },
  } as unknown as ExtensionAPI;
  const extensions = { compact: smartCompactExtension, session: sessionExtension, memory: memoryExtension };
  for (const name of options.packages ?? ["compact", "session", "memory"]) extensions[name](pi);
  return { tools, active, handlers };
}

/** A host context whose confirm dialog records every prompt and answers `approve()`. */
export function hostContext(options: { cwd?: string; approve?: () => boolean; confirmations?: Array<{ title: string; message: string }> } = {}) {
  return {
    cwd: options.cwd ?? process.cwd(),
    hasUI: true,
    getContextUsage: () => undefined,
    ui: {
      confirm: async (title: string, message: string) => {
        options.confirmations?.push({ title, message });
        return options.approve?.() ?? true;
      },
      setStatus: () => { },
    },
    sessionManager: {
      getSessionId: () => "session-a",
      getBranch: () => [{ id: "branch-root" }, { id: "branch-head" }],
    },
  };
}

/** Mirrors the real lifecycle: register finishes, then session_start fires. */
export function startSession(host: ReturnType<typeof registerHost>, ctx: unknown) {
  for (const handler of host.handlers.get("session_start") ?? []) handler({}, ctx);
}
