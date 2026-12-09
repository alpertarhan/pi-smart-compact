import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { runSmartCompact } from "../src/app/run-smart-compact.ts";
import { createPendingSlot } from "../src/app/pending-slot.ts";
import { DEFAULT_CONFIG } from "../../shared/src/constants.ts";
import type { CompactConfig } from "../../shared/src/types.ts";
import { resetLlmClient, setLlmClient } from "../src/infra/llm-client.ts";
import { __resetProcessCalibrationForTests } from "../src/infra/services.ts";
import { resetConfigCache } from "../../shared/src/utils/config.ts";
import { MAP_PROMPT, REDUCER_PROMPT } from "../src/engine/reduce.ts";

// The block engine reaches the model only through the adapter in the block step, which hands each
// request to trackedComplete and on to the host runtime. The runtime takes a Context and reads
// context.messages before anything else (ModelRuntime.stream, normalizeContext). The fakes in the
// other suites accept any body, so this one refuses everything but a Context, as the runtime does.

const NL = "\n";
const model = { id: "runtime-shape", provider: "openai", api: "openai-responses", contextWindow: 100_000, maxTokens: 8_192 } as Model<Api>;
const originalHome = process.env.HOME;
const originalFlag = process.env.SMART_COMPACT_ENGINE;
let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "psc-runtime-shape-"));
  process.env.HOME = home;
  process.env.SMART_COMPACT_ENGINE = "block";
  // Earlier tests train the process-wide token estimate; the pre-run feasibility check reads it.
  __resetProcessCalibrationForTests();
  resetConfigCache();
});
afterEach(() => {
  resetLlmClient();
  process.env.HOME = originalHome;
  if (originalFlag === undefined) delete process.env.SMART_COMPACT_ENGINE;
  else process.env.SMART_COMPACT_ENGINE = originalFlag;
  resetConfigCache();
  fs.rmSync(home, { recursive: true, force: true });
});

/** The prompt text of a request, read the way the runtime reads one; anything but a Context fails here. */
function promptOf(body: unknown): string {
  const messages = (body as { messages?: unknown } | null | undefined)?.messages;
  if (!Array.isArray(messages)) throw new TypeError("undefined is not an object (evaluating 'message of messages')");
  const first = messages[0] as { role?: unknown; content?: unknown } | undefined;
  if (first?.role !== "user" || !Array.isArray(first.content)) throw new TypeError("the first message is not a user message with content blocks");
  return first.content.map((block) => (block as { text?: string }).text ?? "").join("");
}

/** Long alternating turns: more than one small batch. `before` records what precedes them. */
function session(before?: (manager: SessionManager) => void): SessionManager {
  const manager = SessionManager.inMemory(home);
  before?.(manager);
  for (let i = 0; i < 12; i++) {
    manager.appendMessage({ role: "user", content: "Preserve the release evidence. " + "Detail about this task. ".repeat(600), timestamp: i * 2 });
    manager.appendMessage({
      role: "assistant", content: [{ type: "text", text: "Recorded evidence. ".repeat(600) }], api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: i * 2 + 1,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    });
  }
  return manager;
}

/** A model that answers the map and the reducer prompts with valid JSON; every request is recorded by prompt. */
function jsonModel(calls: string[]): void {
  const reducerReply = JSON.stringify({ ops: [], done: [{ t: "The release evidence is preserved", s: "observed" }], inFlight: [], next: [] });
  const mapReply = JSON.stringify({ done: [], decided: [], fixes: [], files: [], lits: [] });
  setLlmClient({
    complete: async (_model, body) => {
      const prompt = promptOf(body);
      const reducer = prompt.startsWith(REDUCER_PROMPT);
      calls.push(reducer ? "reducer" : prompt.startsWith(MAP_PROMPT) ? "map" : "other");
      return { role: "assistant", content: [{ type: "text", text: reducer ? reducerReply : mapReply }], stopReason: "stop" } as never;
    },
  });
}

const ctxFor = (sessionManager: SessionManager): ExtensionContext => ({
  cwd: home, hasUI: false, model, sessionManager,
  ui: { notify() {}, setWidget() {}, setStatus() {} },
  modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: "offline", headers: {} }) },
  getContextUsage: () => ({ tokens: 75_000, contextWindow: 100_000, percent: 75 }),
  compact: () => {},
} as unknown as ExtensionContext);

/** Small batches: more than one, so the window needs its maps. */
const smallBatches: Partial<CompactConfig> = { profiles: { ...DEFAULT_CONFIG.profiles, aggressive: { ...DEFAULT_CONFIG.profiles.aggressive, minChunkTokens: 500, maxChunkTokens: 3_000, batchMaxTokens: 4_000 } } };

const compact = (ctx: ExtensionContext) => runSmartCompact({
  ctx, summaryModel: model, segModel: model, mode: "fast", autoTriggered: true,
  config: { ...DEFAULT_CONFIG, mode: "fast", minContextPercent: 0, zeroCallEnabled: false, requireApproval: false, backupEnabled: false, ...smallBatches },
  pendingRef: createPendingSlot({ ttlMs: 60_000 }), isRunning: { value: false }, cancellationOut: { value: null }, abortSignal: new AbortController().signal,
});

function stagedDetails(outcome: Awaited<ReturnType<typeof runSmartCompact>>) {
  if (outcome.kind !== "staged") throw new Error("the run did not stage: " + JSON.stringify(outcome));
  return outcome.pending.details;
}

describe("block engine requests on the runtime's shape", () => {
  it("sends every map and the reducer as a Context and reaches rung 1", async () => {
    const calls: string[] = [];
    jsonModel(calls);
    const details = stagedDetails(await compact(ctxFor(session())));
    expect(details).toMatchObject({ engine: "block/1", summarySource: "llm", engineRung: 1 });
    // One map per batch, then one reducer; none arrived in any other shape.
    expect(calls.filter((call) => call === "map")).toHaveLength(details.chunkCount!);
    expect(calls.filter((call) => call === "reducer")).toHaveLength(1);
    expect(calls).toHaveLength(details.chunkCount! + 1);
  });

  it("stages over a compaction entry whose block cannot be read", async () => {
    const calls: string[] = [];
    jsonModel(calls);
    // A compaction entry that says it carries a block but carries an empty object.
    const sessionManager = session((manager) => {
      const first = manager.appendMessage({ role: "user", content: "Keep the release checklist.", timestamp: 0 });
      manager.appendCompaction("## Goal" + NL + "Keep the release checklist" + NL, first, 20_000, { engine: "block/1", method: "eesv", topics: [], block: {} });
    });
    const details = stagedDetails(await compact(ctxFor(sessionManager)));
    // No readable base: a first generation, reached on rung 1 like any other.
    expect(details).toMatchObject({ engine: "block/1", summarySource: "llm", engineRung: 1, basesSkipped: 1, block: { gen: 1, entries: [] } });
    expect(calls).toHaveLength(details.chunkCount! + 1);
  });
});
