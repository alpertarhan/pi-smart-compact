import { createEventBus, type EntryRenderer, type EventBus, type ExtensionAPI, type ExtensionCommandContext, type ExtensionToolContext, type MessageRenderer, type RegisteredCommand, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Provider } from "@earendil-works/pi-ai";
import type { TSchema } from "typebox";
import type { PendingCompaction } from "../../packages/shared/src/types.ts";
import type { ConsumeResult, PendingSlot } from "../../packages/compact/src/app/pending-slot.ts";
import type { SessionIdentityContext } from "../../packages/shared/src/infra/session-identity.ts";
import type { SessionRunLock } from "../../packages/shared/src/app/session-run-lock.ts";
import type { SmartCompactPolicy, SmartCompactPolicySnapshot } from "../../packages/compact/src/app/smart-compact-policy.ts";
import { registerSmartCompactTool } from "../../packages/compact/src/app/register-smart-compact-tool.ts";
/** The tests exercise partial tool-call contexts by design; the bridge below carries them through untouched. */

/** What the converted tests assert on: text content plus the display detail. */
export interface ToolCallResult {
  readonly content: ReadonlyArray<{ readonly text: string }>;
  readonly details: { readonly display?: unknown };
}

/** The smart_compact tool as the converted tests use it. */
export interface CapturedSmartCompactTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: { readonly properties: Record<string, { readonly description?: string }> };
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: () => void,
    ctx: unknown,
  ): Promise<ToolCallResult>;
}



export interface SmartCompactToolTestDependencies {
  pendingRef: PendingSlot;
  runLock: SessionRunLock;
  onNativeApplyError: (runId: string) => boolean;
  policy: SmartCompactPolicy;
}
/** Test host: records registrations with real host types; untouched API throws by name. */
class FakePi implements ExtensionAPI {
  readonly tools: Map<string, unknown> = new Map();
  readonly commands = new Map<string, Omit<RegisteredCommand, "name" | "sourceInfo">>();
  readonly handlers = new Map<string, Array<(...args: never[]) => unknown>>();
  readonly events: EventBus = createEventBus();
  readonly appended: Array<{ customType: string; data?: unknown }> = [];
  readonly messageRenderers = new Map<string, unknown>();
  private active: Set<string>;

  constructor(options?: { active?: string[] }) {
    this.active = new Set(options?.active ?? []);
  }

  registerTool<TParams extends TSchema = TSchema, TDetails = unknown, TState = any>(
    tool: ToolDefinition<TParams, TDetails, TState>,
  ): void {
    this.tools.set(tool.name, tool);
  }

  registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">): void {
    this.commands.set(name, options);
  }

  on(event: string, handler: (...args: never[]) => unknown): () => void {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
    return () => {};
  }

  getActiveTools(): string[] {
    return [...this.active];
  }

  setActiveTools(toolNames: string[]): void {
    this.active = new Set(toolNames);
  }

  appendEntry<T = unknown>(customType: string, data?: T): void {
    this.appended.push({ customType, data });
  }
  registerShortcut(...args: Parameters<ExtensionAPI["registerShortcut"]>): ReturnType<ExtensionAPI["registerShortcut"]> {
    void args;
    throw new Error("fakePi: registerShortcut is not stubbed");
  }

  registerFlag(...args: Parameters<ExtensionAPI["registerFlag"]>): ReturnType<ExtensionAPI["registerFlag"]> {
    void args;
    throw new Error("fakePi: registerFlag is not stubbed");
  }

  getFlag(...args: Parameters<ExtensionAPI["getFlag"]>): ReturnType<ExtensionAPI["getFlag"]> {
    void args;
    throw new Error("fakePi: getFlag is not stubbed");
  }

  registerMessageRenderer<T = unknown>(customType: string, renderer: MessageRenderer<T>): void {
    this.messageRenderers.set(customType, renderer);
  }

  registerMarkdownTransformer(...args: Parameters<ExtensionAPI["registerMarkdownTransformer"]>): ReturnType<ExtensionAPI["registerMarkdownTransformer"]> {
    void args;
    throw new Error("fakePi: registerMarkdownTransformer is not stubbed");
  }

  registerEntryRenderer<T = unknown>(_customType: string, _renderer: EntryRenderer<T>): void {
    throw new Error("fakePi: registerEntryRenderer is not stubbed");
  }

  registerToolRenderer(...args: Parameters<ExtensionAPI["registerToolRenderer"]>): ReturnType<ExtensionAPI["registerToolRenderer"]> {
    void args;
    throw new Error("fakePi: registerToolRenderer is not stubbed");
  }

  sendMessage(...args: Parameters<ExtensionAPI["sendMessage"]>): ReturnType<ExtensionAPI["sendMessage"]> {
    void args;
    throw new Error("fakePi: sendMessage is not stubbed");
  }

  sendUserMessage(...args: Parameters<ExtensionAPI["sendUserMessage"]>): ReturnType<ExtensionAPI["sendUserMessage"]> {
    void args;
    throw new Error("fakePi: sendUserMessage is not stubbed");
  }

  setSessionName(...args: Parameters<ExtensionAPI["setSessionName"]>): ReturnType<ExtensionAPI["setSessionName"]> {
    void args;
    throw new Error("fakePi: setSessionName is not stubbed");
  }

  getSessionName(...args: Parameters<ExtensionAPI["getSessionName"]>): ReturnType<ExtensionAPI["getSessionName"]> {
    void args;
    throw new Error("fakePi: getSessionName is not stubbed");
  }

  setLabel(...args: Parameters<ExtensionAPI["setLabel"]>): ReturnType<ExtensionAPI["setLabel"]> {
    void args;
    throw new Error("fakePi: setLabel is not stubbed");
  }

  exec(...args: Parameters<ExtensionAPI["exec"]>): ReturnType<ExtensionAPI["exec"]> {
    void args;
    throw new Error("fakePi: exec is not stubbed");
  }

  getAllTools(...args: Parameters<ExtensionAPI["getAllTools"]>): ReturnType<ExtensionAPI["getAllTools"]> {
    void args;
    throw new Error("fakePi: getAllTools is not stubbed");
  }

  getSettings(...args: Parameters<ExtensionAPI["getSettings"]>): ReturnType<ExtensionAPI["getSettings"]> {
    void args;
    throw new Error("fakePi: getSettings is not stubbed");
  }

  getCommands(...args: Parameters<ExtensionAPI["getCommands"]>): ReturnType<ExtensionAPI["getCommands"]> {
    void args;
    throw new Error("fakePi: getCommands is not stubbed");
  }

  setModel(...args: Parameters<ExtensionAPI["setModel"]>): ReturnType<ExtensionAPI["setModel"]> {
    void args;
    throw new Error("fakePi: setModel is not stubbed");
  }

  getThinkingLevel(...args: Parameters<ExtensionAPI["getThinkingLevel"]>): ReturnType<ExtensionAPI["getThinkingLevel"]> {
    void args;
    throw new Error("fakePi: getThinkingLevel is not stubbed");
  }

  setThinkingLevel(...args: Parameters<ExtensionAPI["setThinkingLevel"]>): ReturnType<ExtensionAPI["setThinkingLevel"]> {
    void args;
    throw new Error("fakePi: setThinkingLevel is not stubbed");
  }

  unregisterProvider(...args: Parameters<ExtensionAPI["unregisterProvider"]>): ReturnType<ExtensionAPI["unregisterProvider"]> {
    void args;
    throw new Error("fakePi: unregisterProvider is not stubbed");
  }

  registerMcpServer(...args: Parameters<ExtensionAPI["registerMcpServer"]>): ReturnType<ExtensionAPI["registerMcpServer"]> {
    void args;
    throw new Error("fakePi: registerMcpServer is not stubbed");
  }

  unregisterMcpServer(...args: Parameters<ExtensionAPI["unregisterMcpServer"]>): ReturnType<ExtensionAPI["unregisterMcpServer"]> {
    void args;
    throw new Error("fakePi: unregisterMcpServer is not stubbed");
  }

  getMcpServers(...args: Parameters<ExtensionAPI["getMcpServers"]>): ReturnType<ExtensionAPI["getMcpServers"]> {
    void args;
    throw new Error("fakePi: getMcpServers is not stubbed");
  }

  registerVirtualModel(...args: Parameters<ExtensionAPI["registerVirtualModel"]>): ReturnType<ExtensionAPI["registerVirtualModel"]> {
    void args;
    throw new Error("fakePi: registerVirtualModel is not stubbed");
  }

  unregisterVirtualModel(...args: Parameters<ExtensionAPI["unregisterVirtualModel"]>): ReturnType<ExtensionAPI["unregisterVirtualModel"]> {
    void args;
    throw new Error("fakePi: unregisterVirtualModel is not stubbed");
  }
  registerProvider(provider: Provider): void;
  registerProvider(name: string, config: Parameters<ExtensionAPI["registerProvider"]>[1]): void;
  registerProvider(...args: [Provider] | [string, Parameters<ExtensionAPI["registerProvider"]>[1]]): void {
    void args;
    throw new Error("fakePi: registerProvider is not stubbed");
  }

}

export function fakePi(options?: { active?: string[] }): FakePi {
  return new FakePi(options);
}

/** Pending slot with caller-supplied presence; the rest never fires in these tests. */
export function fakePendingSlot(peek: (sessionId?: string) => unknown): PendingSlot {
  return {
    set: (_pending: PendingCompaction) => {},
    consume: (_ctx: SessionIdentityContext): ConsumeResult => {
      throw new Error("fakePendingSlot: consume is not stubbed");
    },
    clear: () => {},
    isPresent: () => false,
    peek: sessionId => peek(sessionId) as Readonly<PendingCompaction> | null,
    size: () => 0,
  };
}

/** Run lock with caller-supplied overrides (e.g. a throwing acquire). */
export function fakeRunLock(overrides?: Partial<SessionRunLock>): SessionRunLock {
  return {
    value: false,
    acquire: () => false,
    release: () => {},
    isSessionActive: () => false,
    size: () => 0,
    ...overrides,
  };
}

/** Policy with caller-supplied tool access; update/reset never fire in these tests. */
export function fakePolicy(enabled: boolean, overrides?: Partial<SmartCompactPolicy>): SmartCompactPolicy {
  const snapshot: SmartCompactPolicySnapshot = {
    agentToolAccess: "inherit",
    agentToolEnabled: enabled,
    autoTrigger: false,
    showStatus: false,
  };
  return {
    snapshot: () => snapshot,
    branchOverrides: () => ({}),
    isAgentToolEnabled: () => enabled,
    isAutoTriggerEnabled: () => false,
    restore: () => {
      throw new Error("fakePolicy: restore is not stubbed");
    },
    update: () => {
      throw new Error("fakePolicy: update is not stubbed");
    },
    reset: () => {
      throw new Error("fakePolicy: reset is not stubbed");
    },
    ...overrides,
  };
}

/** Bridge a partial test context to the tool's full context. The object passes through untouched, so behavior is identical to the previous as-any version. */
function asToolContext(ctx: unknown): ExtensionToolContext {
  return ctx as ExtensionToolContext;
}

function toCapturedTool(definition: ToolDefinition): CapturedSmartCompactTool {
  const properties = "properties" in definition.parameters ? definition.parameters.properties : {};
  const tool: CapturedSmartCompactTool = {
    name: definition.name,
    description: definition.description,
    parameters: { properties: properties as Record<string, { readonly description?: string }> },
    execute: async (toolCallId, params, signal, onUpdate, ctx) => {
      const raw = await definition.execute(toolCallId, params, signal, onUpdate, asToolContext(ctx));
      const first = raw.content[0] as { readonly text: string };
      return {
        content: [{ text: first.text }],
        details: { display: (raw.details as { readonly display?: unknown } | null | undefined)?.display },
      };
    },
  };
  return tool;
}

export function captureSmartCompactTool(
  dependencies: SmartCompactToolTestDependencies,
  options?: { active?: string[] },
): { pi: FakePi; tool: CapturedSmartCompactTool } {
  const pi = fakePi(options);
  registerSmartCompactTool(pi, dependencies);
  return { pi, tool: toolFromPi(pi) };
}

export function toolFromPi(pi: FakePi, name = "smart_compact"): CapturedSmartCompactTool {
  const stored = pi.tools.get(name);
  if (!stored) throw new Error("fakePi: " + name + " was not registered");
  return toCapturedTool(stored as ToolDefinition);
}

export function captureSmartCompactCommand(pi: FakePi, name: string): { handler: (name: string, ctx: unknown) => Promise<unknown> } {
  const command = pi.commands.get(name);
  if (!command) throw new Error("fakePi: command " + name + " was not registered");
  return {
    handler: async (commandName, ctx) => command.handler(commandName, ctx as ExtensionCommandContext),
  };
}
