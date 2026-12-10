import { beforeEach, describe, expect, it } from "bun:test";
import smartCompactExtension from "../src/index.ts";
import { dropsChangedThinking, observeThinkingBinding, resetThinkingBindingForTests } from "../packages/compact/src/app/thinking-binding.ts";

const opus = { provider: "anthropic", id: "claude-opus-5-5", api: "anthropic-messages" };
const dropBlock = { system: [], messages: [{ role: "user", content: "hi" }], thinking: { type: "adaptive", display: "summarized", block_binding: { prefix_mismatch_behavior: "drop_block" } } };
const strict = { ...dropBlock, thinking: { ...dropBlock.thinking, block_binding: { prefix_mismatch_behavior: "error" } } };

beforeEach(() => resetThinkingBindingForTests());

function extension() {
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  const api = new Proxy(
    {
      on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
      registerCommand: () => { },
      registerTool: () => { },
      getActiveTools: () => [],
      setActiveTools: () => { },
    },
    { get: (target, key) => (key in target ? target[key as keyof typeof target] : () => { }) },
  );
  smartCompactExtension(api as never);
  return async (name: string, event: unknown, ctx: unknown) => {
    for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
  };
}

describe("the thinking binding of outgoing requests", () => {
  it("is recorded per model and thinking level from before_provider_request", async () => {
    const dispatch = extension();
    const ctx = { model: opus, thinkingLevel: "high" };
    expect(dropsChangedThinking(opus, "high")).toBe(false);
    await dispatch("before_provider_request", { type: "before_provider_request", payload: dropBlock }, ctx);
    expect(dropsChangedThinking(opus, "high")).toBe(true);
    // Another thinking level, or another model, has not been seen.
    expect(dropsChangedThinking(opus, "medium")).toBe(false);
    expect(dropsChangedThinking({ ...opus, id: "claude-sonnet-5-5" }, "high")).toBe(false);
  });

  it("follows the latest request: a strict binding or disabled thinking ends it", () => {
    const ctx = { model: opus, thinkingLevel: "high" };
    observeThinkingBinding(dropBlock, ctx);
    observeThinkingBinding(strict, ctx);
    expect(dropsChangedThinking(opus, "high")).toBe(false);
    observeThinkingBinding(dropBlock, ctx);
    observeThinkingBinding({ ...dropBlock, thinking: { type: "disabled" } }, ctx);
    expect(dropsChangedThinking(opus, "high")).toBe(false);
  });

  it("ignores other APIs and a model that is not set", () => {
    observeThinkingBinding(dropBlock, { model: { ...opus, provider: "openai", api: "openai-completions" }, thinkingLevel: "high" });
    expect(dropsChangedThinking({ ...opus, provider: "openai", api: "openai-completions" }, "high")).toBe(false);
    observeThinkingBinding(dropBlock, { model: undefined, thinkingLevel: "high" });
    observeThinkingBinding({ messages: [] }, { model: opus, thinkingLevel: "high" });
    expect(dropsChangedThinking(opus, "high")).toBe(false);
  });
});
