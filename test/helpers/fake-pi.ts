import { createEventBus, type ExtensionAPI, type ExtensionCommandContext, type ExtensionToolContext, type RegisteredCommand, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { MessageRenderer, ToolInfo } from "@earendil-works/pi-coding-agent";
import type { JsonValue, TextContent } from "@earendil-works/pi-ai";
import type { TSchema } from "typebox";
import type { PendingCompaction } from "../../packages/shared/src/types.ts";
import type { ConsumeResult, PendingSlot } from "../../packages/compact/src/app/pending-slot.ts";
import type { SessionIdentityContext } from "../../packages/shared/src/infra/session-identity.ts";
import type { SessionRunLock } from "../../packages/shared/src/app/session-run-lock.ts";
import type { SmartCompactPolicy } from "../../packages/compact/src/app/smart-compact-policy.ts";
import { registerSmartCompactTool } from "../../packages/compact/src/app/register-smart-compact-tool.ts";

/** The host members the smart_compact registration touches. */

type SmartCompactHost = Pick<
  ExtensionAPI,
  | "registerTool"
  | "registerCommand"
  | "on"
  | "events"
  | "getActiveTools"
  | "getSettings"
  | "setActiveTools"
  | "appendEntry"
  | "registerMessageRenderer"
  | "getAllTools"
> & { registerEntryRenderer?: ExtensionAPI["registerEntryRenderer"] };;

/** What the converted tests assert on: text content plus the display detail. */
export interface ToolCallResult {
  readonly content: ReadonlyArray<{ readonly text: string }>;
  readonly details: { readonly display?: unknown };
}

/** Result shape the context-control tests assert on: text content plus every details member they read. */
export type CapturedContextToolDetails = {
  readonly userConfirmed: JsonValue;
  readonly anchor: { readonly summary: string };
  readonly display: { readonly pressurePercent: number };
  readonly runId: string;
};
export interface CapturedContextToolResult {
  readonly content: TextContent[];
  readonly details: CapturedContextToolDetails;
  readonly terminate?: boolean;
}

/** A tool whose execute the tests call and whose raw response they assert on. */
export interface CapturedContextTool {
  readonly name: string;
  readonly description: string;
  readonly executionMode: ToolDefinition["executionMode"];
  readonly parameters: unknown;
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: (() => void) | undefined,
    ctx: unknown,
  ): Promise<CapturedContextToolResult>;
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
/** Test host: unstubbed members throw by name through the Proxy. */
export function fakePi(options?: { active?: string[] }): {
  pi: ExtensionAPI;
  tools: Map<string, unknown>;
  commands: Map<string, Omit<RegisteredCommand, "name" | "sourceInfo">>;
  handlers: Map<string, Array<(...args: unknown[]) => unknown>>;
  /** Every appendEntry the extension made, in order. */
  appended: Array<{ customType: string; data?: unknown }>;
} {
  const tools = new Map<string, unknown>();
  const commands = new Map<string, Omit<RegisteredCommand, "name" | "sourceInfo">>();
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const recordHandler = (handler: (...args: never[]) => unknown): ((...args: unknown[]) => unknown) =>
    (...args: unknown[]) => handler(...(args as never[]));
  const appended: Array<{ customType: string; data?: unknown }> = [];
  const messageRenderers = new Map<string, unknown>();
  const entryRenderers = new Map<string, unknown>();
  const active = new Set(options?.active ?? []);
  const base = {
    registerTool<TParams extends TSchema = TSchema, TDetails = unknown, TState = any>(
      tool: ToolDefinition<TParams, TDetails, TState>,
    ): void {
      tools.set(tool.name, tool);
    },
    registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">): void {
      commands.set(name, options);
    },
    on(event: string, handler: (...args: never[]) => unknown): () => void {
      const list = handlers.get(event) ?? [];
      list.push(recordHandler(handler));
      handlers.set(event, list);
      return () => {};
    },
    events: createEventBus(),
    getSettings: () => ({}),
    getActiveTools(): string[] {
      return [...active];
    },
    getAllTools(): ToolInfo[] {
      return [...tools.values()] as ToolInfo[];
    },
    setActiveTools(toolNames: string[]): void {
      active.clear();
      for (const name of toolNames) active.add(name);
    },
    appendEntry<T = unknown>(customType: string, data?: T): void {
      appended.push({ customType, data });
    },
    registerMessageRenderer<T = unknown>(customType: string, renderer: MessageRenderer<T>): void {
      messageRenderers.set(customType, renderer);
    },
    registerEntryRenderer(customType: string, renderer: unknown): void {
      entryRenderers.set(customType, renderer);
    },
  } satisfies SmartCompactHost;
  const pi = new Proxy(base, {
    get(target, property) {
      if (property in target) return Reflect.get(target, property);
      if (typeof property === "symbol" || property === "then" || property === "toJSON" || property === "asymmetricMatch") return undefined;
      return (..._args: never[]) => {
        throw new Error(`fakePi: ${String(property)} is not stubbed`);
      };
    },
  }) as unknown as ExtensionAPI;
  return { pi, tools, commands, handlers, appended };
}
/** Pending slot: every member the test does not supply throws by name. */
export function fakePendingSlot(peek?: (sessionId?: string) => unknown): PendingSlot {
  const missing = (member: string): never => {
    throw new Error(`fakePendingSlot: ${member} is not stubbed`);
  };
  return {
    set: () => missing("set"),
    consume: (_ctx: SessionIdentityContext): ConsumeResult => missing("consume"),
    clear: () => missing("clear"),
    isPresent: () => missing("isPresent"),
    peek:
      peek === undefined
        ? () => missing("peek")
        : sessionId => peek(sessionId) as Readonly<PendingCompaction> | null,
    size: () => missing("size"),
  };
}

/** Run lock: every member the test does not supply throws by name. */
export function fakeRunLock(overrides?: Partial<SessionRunLock>): SessionRunLock {
  const missing = (member: string): never => {
    throw new Error(`fakeRunLock: ${member} is not stubbed`);
  };
  return {
    get value(): boolean {
      if (overrides?.value !== undefined) return overrides.value;
      return missing("value");
    },
    acquire: overrides?.acquire ?? (() => missing("acquire")),
    release: overrides?.release ?? (() => missing("release")),
    isSessionActive: overrides?.isSessionActive ?? (() => missing("isSessionActive")),
    size: overrides?.size ?? (() => missing("size")),
  };
}

/** Policy: every member the test does not supply throws by name. */
export function fakePolicy(overrides?: Partial<SmartCompactPolicy>): SmartCompactPolicy {
  const missing = (member: string): never => {
    throw new Error(`fakePolicy: ${member} is not stubbed`);
  };
  return {
    snapshot: overrides?.snapshot ?? (() => missing("snapshot")),
    branchOverrides: overrides?.branchOverrides ?? (() => missing("branchOverrides")),
    isAgentToolEnabled: overrides?.isAgentToolEnabled ?? (() => missing("isAgentToolEnabled")),
    isAutoTriggerEnabled: overrides?.isAutoTriggerEnabled ?? (() => missing("isAutoTriggerEnabled")),
    restore: overrides?.restore ?? (() => missing("restore")),
    update: overrides?.update ?? (() => missing("update")),
    reset: overrides?.reset ?? (() => missing("reset")),
  };
}

/** Bridge a partial test context to the tool's full context. The object passes through untouched, so behavior matches the bare fakes it replaces. */
function asToolContext(ctx: unknown): ExtensionToolContext {
  return ctx as ExtensionToolContext;
}

function toCapturedTool(definition: ToolDefinition): CapturedSmartCompactTool {
  return {
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters as CapturedSmartCompactTool["parameters"],
    execute: async (toolCallId, params, signal, onUpdate, ctx) => {
      const raw = await definition.execute(toolCallId, params, signal, onUpdate, asToolContext(ctx));
      return raw as unknown as ToolCallResult;
    },
  };
}

export function captureSmartCompactTool(
  dependencies: SmartCompactToolTestDependencies,
  options?: { active?: string[] },
): { pi: ExtensionAPI; tool: CapturedSmartCompactTool } {
  const { pi, tools } = fakePi(options);
  registerSmartCompactTool(pi, dependencies);
  return { pi, tool: toolFromPi(tools) };
}

function readTool(tools: Map<string, unknown>, name: string): ToolDefinition {
  const stored = tools.get(name);
  if (!stored) throw new Error("fakePi: " + name + " was not registered");
  return stored as ToolDefinition;
}

export function toolFromPi(tools: Map<string, unknown>, name = "smart_compact"): CapturedSmartCompactTool {
  return toCapturedTool(readTool(tools, name));
}

export function captureContextTool(tools: Map<string, unknown>, name: string): CapturedContextTool {
  const definition = readTool(tools, name);
  return {
    name: definition.name,
    description: definition.description,
    executionMode: definition.executionMode,
    parameters: definition.parameters,
    execute: async (toolCallId, params, signal, onUpdate, ctx) => {
      const raw = await definition.execute(toolCallId, params, signal, onUpdate, ctx as ExtensionToolContext);
      return raw as CapturedContextToolResult;
    },
  };
}

export function captureSmartCompactCommand(
  commands: Map<string, Omit<RegisteredCommand, "name" | "sourceInfo">>,
  name: string,
): { handler: (name: string, ctx: unknown) => Promise<unknown> } {
  const command = commands.get(name);
  if (!command) throw new Error("fakePi: command " + name + " was not registered");
  return {
    handler: async (commandName, ctx) => command.handler(commandName, ctx as ExtensionCommandContext),
  };
}
