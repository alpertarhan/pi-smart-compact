import { describe, expect, it } from "bun:test";
import { registerAnchorCache } from "../src/app/anchor-cache.ts";

type Handler = (event: { type: string; payload: unknown }, ctx: unknown) => unknown;
type Flags = { contextNavigationEnabled: boolean; contextCacheRetention: "auto" | "long" };

function hook(flags: Flags = { contextNavigationEnabled: true, contextCacheRetention: "auto" }) {
  let handler: Handler | undefined;
  registerAnchorCache({ on: (event: string, fn: Handler) => void (event === "before_provider_request" && (handler = fn)) } as never, {
    config: () => flags,
  });
  return {
    flags,
    run: (payload: unknown, branch: unknown[], model?: { provider: string; id: string }) =>
      handler!({ type: "before_provider_request", payload }, {
        sessionManager: { getBranch: () => branch },
        ...(model ? { model } : {}),
      }),
  };
}

interface Control {
  type: "ephemeral";
  ttl?: string;
}

interface Block {
  type: string;
  text?: string;
  tool_use_id?: string;
  cache_control?: Control;
  [key: string]: unknown;
}

interface Payload {
  model: string;
  system: Block[];
  tools: Block[];
  messages: Array<{ role: string; content: Block[] }>;
}

const marker = (ttl?: "1h"): Control => ({ type: "ephemeral" as const, ...(ttl ? { ttl } : {}) });

/** pi-ai shaped Anthropic payload: per round an assistant tool_use turn and a user tool_result turn; rolling marker on the last block. */
function payload(rounds: string[][], opts: { systemMarkers?: number; ttl?: "1h"; shared?: boolean } = {}): Payload {
  const shared = marker(opts.ttl);
  const control = () => (opts.shared ? shared : marker(opts.ttl));
  const messages: Payload["messages"] = [{ role: "user", content: [{ type: "text", text: "task" }] }];
  for (const ids of rounds) {
    messages.push({ role: "assistant", content: ids.map((id) => ({ type: "tool_use", id, name: "tool", input: {} })) });
    messages.push({ role: "user", content: ids.map((id) => ({ type: "tool_result", tool_use_id: id, content: "result" })) });
  }
  messages.at(-1)!.content.at(-1)!.cache_control = control();
  return {
    model: "claude",
    system: Array.from({ length: opts.systemMarkers ?? 1 }, (_, i) => ({ type: "text", text: `system ${i}`, cache_control: control() })),
    tools: [{ type: "custom", name: "tool", input_schema: {}, cache_control: control() }],
    messages,
  };
}

const toolAnchor = (toolCallId: string, toolName = "smart_navigation") => ({
  type: "message",
  message: { role: "toolResult", toolName, toolCallId, content: [], details: { anchor: { name: toolCallId, summary: "s", targetId: "" } } },
});

/** Marker layout in render order; message markers named by tool_use_id or text. */
function layout(value: Payload): string[] {
  const out: string[] = [];
  for (const block of value.system) if (block.cache_control) out.push("system");
  for (const block of value.tools) if (block.cache_control) out.push("tools");
  for (const message of value.messages) {
    for (const block of message.content) if (block.cache_control) out.push(block.tool_use_id ?? block.text ?? block.type);
  }
  return out;
}

function ttls(value: Payload): Array<string | undefined> {
  const all = [...value.system, ...value.tools, ...value.messages.flatMap((m) => m.content)];
  return all.flatMap((b) => (b.cache_control ? [b.cache_control.ttl] : []));
}

describe("anchor cache layout", () => {
  it("steady state: the newest anchor holds a marker and the rolling tail stays", () => {
    const value = payload([["w1"], ["M"], ["w2"], ["N"], ["w3"]]);
    expect(hook().run(value, [toolAnchor("M"), toolAnchor("N")])).toBe(value);
    expect(layout(value)).toEqual(["system", "tools", "N", "w3"]);
  });

  it("transition: the previous anchor bridges the freshly written span", () => {
    const value = payload([["w1"], ["M"], ["w2"], ["N"]]);
    hook().run(value, [toolAnchor("M"), toolAnchor("N")]);
    expect(layout(value)).toEqual(["system", "tools", "M", "N"]);
  });

  it("transition with parallel results: the bridge yields the tools marker, never the rolling tail", () => {
    const value = payload([["w1"], ["M"], ["w2"], ["N", "w3"]]);
    hook().run(value, [toolAnchor("M"), toolAnchor("N")]);
    expect(layout(value)).toEqual(["system", "M", "N", "w3"]);
  });

  it("the bridge displaces a redundant system marker, never the last system marker", () => {
    const value = payload([["M"], ["w1"], ["N"]], { systemMarkers: 2 });
    hook().run(value, [toolAnchor("M"), toolAnchor("N")]);
    expect(layout(value)).toEqual(["system", "tools", "M", "N"]);
    expect(value.system[1].cache_control).toBeDefined();
  });

  it("OAuth layout (identity + system markers): the rolling tail survives so later turns keep writing", () => {
    // pi-ai OAuth payloads already carry four markers; the anchor must not push the tail out.
    const value = payload([["w1"], ["N"], ["w2"]], { systemMarkers: 2 });
    hook().run(value, [toolAnchor("N")]);
    expect(layout(value)).toEqual(["system", "tools", "N", "w2"]);
    expect(value.system[0].cache_control).toBeUndefined();
  });

  it("anchors from the same fresh round are not bridge targets", () => {
    const value = payload([["A"], ["w1"], ["M", "N"]]);
    hook().run(value, [toolAnchor("A"), toolAnchor("M"), toolAnchor("N")]);
    expect(layout(value)).toEqual(["system", "tools", "A", "N"]);
  });

  it("drops historical message markers before the anchor and caps at four", () => {
    const value = payload([["w1"], ["N"], ["w2"], ["w3"]], { systemMarkers: 2 });
    value.messages[2].content[0].cache_control = marker();
    value.messages[6].content[0].cache_control = marker();
    hook().run(value, [toolAnchor("N")]);
    // w1 precedes the anchor; over the cap, stale message markers yield first, then the
    // redundant system marker; the rolling tail w3 is never evicted.
    expect(layout(value)).toEqual(["system", "tools", "N", "w3"]);
  });

  it("1h retention: message markers share 5m until the branch pauses, then 1h, without mutating shared controls", () => {
    const now = Date.now();
    const minutes = (value: number) => now - value * 60_000;
    /** A reply that ran from `start` to `end` minutes ago. */
    const reply = (start: number, end: number) => ({
      type: "message", timestamp: new Date(minutes(end)).toISOString(), message: { role: "assistant", timestamp: minutes(start) },
    });
    const warm = (at: number) => ({ type: "usage", kind: "cache_warm", timestamp: new Date(minutes(at)).toISOString() });
    const run = (rounds: string[][], branch: unknown[]) => {
      const value = payload(rounds, { ttl: "1h", shared: true });
      const shared = value.system[0].cache_control!;
      hook().run(value, branch);
      expect(shared.ttl).toBe("1h");
      return ttls(value);
    };
    const anchors = [toolAnchor("M"), toolAnchor("N")];
    const short = ["1h", "1h", "5m", "5m"];
    const long = ["1h", "1h", "1h", "1h"];

    // A new anchor and the requests after it use the same TTL, so nothing cached is written again.
    for (const rounds of [[["M"], ["w1"], ["N"]], [["M"], ["N"], ["w1"]], [["M"], ["N", "w1"]]]) {
      expect(run(rounds, [reply(9, 8), reply(4, 1), ...anchors]).slice(-2)).toEqual(["5m", "5m"]);
      expect(run(rounds, [reply(20, 19), reply(2, 1), ...anchors]).slice(-2)).toEqual(["1h", "1h"]);
    }
    const steady = [["N"], ["w1"]];
    expect(run(steady, anchors)).toEqual(short);
    // The pause that ends with this request counts. So does a long reply: the lifetime runs from its start.
    expect(run(steady, [reply(8, 6), ...anchors])).toEqual(long);
    expect(run(steady, [reply(12, 1), ...anchors])).toEqual(long);
    // A cache refresh keeps the entries alive.
    expect(run(steady, [reply(8, 7), warm(3), ...anchors])).toEqual(short);
    expect(run(steady, [reply(12, 11), warm(8), reply(4, 1), ...anchors])).toEqual(short);
  });

  it("1h retention: a nested marker never puts 1h after 5m", () => {
    const value = payload([["N"], ["w1"]], { ttl: "1h" });
    delete value.tools[0].cache_control;
    const nested = { type: "text", text: "part", cache_control: marker("1h") };
    value.messages[4].content[0].content = [nested];
    hook().run(value, [toolAnchor("N")]);
    expect(nested.cache_control?.ttl).toBe("5m");
  });

  it("contextCacheRetention long keeps every marker at 1h without a pause", () => {
    const value = payload([["N"], ["w1"]], { ttl: "1h" });
    hook({ contextNavigationEnabled: true, contextCacheRetention: "long" }).run(value, [toolAnchor("N")]);
    expect(ttls(value)).toEqual(["1h", "1h", "1h", "1h"]);
  });

  it("default retention adds no explicit TTL, whatever the setting", () => {
    for (const contextCacheRetention of ["auto", "long"] as const) {
      const value = payload([["N"], ["w1"]]);
      hook({ contextNavigationEnabled: true, contextCacheRetention }).run(value, [toolAnchor("N")]);
      expect(ttls(value)).toEqual([undefined, undefined, undefined, undefined]);
    }
  });

  it("finds anchors created on another model by their pi-ai-normalized tool_use_id", () => {
    const rawId = "call_Z9yX8wV7uT6sR5qP4oN3mL2k|fc_0123456789abcdef0123456789abcdef0123456789abcdef01";
    const wireId = "call_Z9yX8wV7uT6sR5qP4oN3mL2k_fc_0123456789abcdef0123456789abcde";
    const steady = payload([["w1"], [wireId], ["w2"]]);
    hook().run(steady, [toolAnchor(rawId)]);
    expect(layout(steady)).toEqual(["system", "tools", wireId, "w2"]);

    const transition = payload([[wireId], ["w1"], ["N"]]);
    hook().run(transition, [toolAnchor(rawId), toolAnchor("N")]);
    expect(layout(transition)).toEqual(["system", "tools", wireId, "N"]);
  });

  it("reads anchors recorded by the old `context` tool as session data", () => {
    const value = payload([["w1"], ["old"], ["w2"]]);
    hook().run(value, [toolAnchor("old", "context")]);
    expect(layout(value)).toEqual(["system", "tools", "old", "w2"]);
  });

  it("ignores tool results without anchor details", () => {
    const value = payload([["w1"], ["plain"], ["w2"]]);
    const before = JSON.stringify(value);
    expect(hook().run(value, [{ type: "message", message: { role: "toolResult", toolName: "smart_navigation", toolCallId: "plain", details: {} } }])).toBeUndefined();
    expect(JSON.stringify(value)).toBe(before);
  });

  it("a nested tool_result marker yields to the owned anchor, never the rolling tail", () => {
    const value = payload([["read"], ["anchor"], ["w1"]]);
    const nested = { type: "text", text: "old", cache_control: marker() };
    value.messages[2].content[0].content = [nested];
    expect(hook().run(value, [toolAnchor("anchor")])).toBe(value);
    expect(layout(value)).toEqual(["system", "tools", "anchor", "w1"]);
    expect(nested.cache_control).toBeUndefined();
  });

  it("places the marker on a human anchor custom message", () => {
    const value = payload([["w1"], ["w2"]]);
    const text = "Anchor: parser-done\nParser refactor finished.";
    value.messages.splice(3, 0, { role: "user", content: [{ type: "text", text }] });
    const entry = {
      type: "custom_message",
      customType: "smart-context-anchor",
      content: text,
      display: true,
      details: { anchor: { name: "parser-done", summary: "Parser refactor finished.", targetId: "" } },
    };
    hook().run(value, [entry]);
    expect(layout(value)).toEqual(["system", "tools", text, "w2"]);
  });
});

describe("anchor cache gates", () => {
  it("always rewrites markers while navigation is on, and leaves the payload byte-identical when it is off", () => {
    const h = hook();
    const branch = [toolAnchor("M"), toolAnchor("N")];
    const before = JSON.stringify(payload([["w1"], ["M"], ["w2"], ["N"], ["w3"]]));
    const on = payload([["w1"], ["M"], ["w2"], ["N"], ["w3"]]);
    h.run(on, branch);
    expect(layout(on)).toEqual(["system", "tools", "N", "w3"]);

    h.flags.contextNavigationEnabled = false;
    const navOff = payload([["w1"], ["M"], ["w2"], ["N"], ["w3"]]);
    expect(h.run(navOff, branch)).toBeUndefined();
    expect(JSON.stringify(navOff)).toBe(before);
  });

  it("leaves non-Anthropic payloads untouched", () => {
    const openai = {
      messages: [
        { role: "system", content: "sys" },
        { role: "tool", tool_call_id: "N", content: [{ type: "tool_result", tool_use_id: "N", content: "r" }] },
        { role: "user", content: [{ type: "text", text: "x", cache_control: marker() }] },
      ],
      tools: [{ type: "function", function: { name: "tool" } }],
    };
    const before = JSON.stringify(openai);
    expect(hook().run(openai, [toolAnchor("N")])).toBeUndefined();
    expect(JSON.stringify(openai)).toBe(before);
  });

  it("adds nothing without an existing rolling message marker (retention none)", () => {
    const value = payload([["w1"], ["N"], ["w2"]]);
    delete value.messages.at(-1)!.content.at(-1)!.cache_control;
    const before = JSON.stringify(value);
    expect(hook().run(value, [toolAnchor("N")])).toBeUndefined();
    expect(JSON.stringify(value)).toBe(before);
  });

  it("skips all rewriting when the anchor is outside the projected history", () => {
    // Mixed TTLs and five markers would be rewritten if the hook touched this payload.
    const value = payload([["w1"], ["w2"]], { ttl: "1h", systemMarkers: 3 });
    value.messages[2].content[0].cache_control = marker();
    const before = JSON.stringify(value);
    expect(hook().run(value, [toolAnchor("compacted-away"), { type: "message", message: { role: "user", content: "hi" } }])).toBeUndefined();
    expect(JSON.stringify(value)).toBe(before);
  });

  it("skips providers that ignore message-level markers (documented top-level-only contract)", () => {
    // Moonshot's Anthropic-compatible endpoint reads only a top-level
    // cache_control field; moving message markers there is a silent no-op.
    const branch = [toolAnchor("M"), toolAnchor("N")];
    const value = payload([["w1"], ["M"], ["w2"], ["N"], ["w3"]]);
    const before = JSON.stringify(value);
    expect(hook().run(value, branch, { provider: "kimi-coding", id: "kimi-k3" })).toBeUndefined();
    expect(JSON.stringify(value)).toBe(before);
  });

  it("keeps rewriting for providers without a documented top-level-only contract", () => {
    const branch = [toolAnchor("M"), toolAnchor("N")];
    const value = payload([["w1"], ["M"], ["w2"], ["N"], ["w3"]]);
    hook().run(value, branch, { provider: "zai-anthropic", id: "glm-5.3" });
    expect(layout(value)).toEqual(["system", "tools", "N", "w3"]);
  });

  it("keeps rewriting when the route carries no model identity (legacy fakes, host gaps)", () => {
    const branch = [toolAnchor("M"), toolAnchor("N")];
    const value = payload([["w1"], ["M"], ["w2"], ["N"], ["w3"]]);
    hook().run(value, branch);
    expect(layout(value)).toEqual(["system", "tools", "N", "w3"]);
  });
});
