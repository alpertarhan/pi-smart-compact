import { performance } from "node:perf_hooks";
import { PROFILES } from "../packages/shared/src/constants.ts";
import {
  buildToolCallIndex,
  extractStructured,
} from "../packages/compact/src/utils/extraction.ts";
import { pruneRedundant } from "../packages/compact/src/utils/pruning.ts";
import { parseSummary } from "../packages/compact/src/domain/summary-parse.ts";
import {
  buildKnownPathReferenceIndex,
  buildPathNeedleOwnershipIndex,
  buildUniquePathNeedles,
} from "../packages/compact/src/utils/file-needles.ts";
import { extractFileRefs } from "../packages/compact/src/utils/file-ref-detect.ts";
import { chunkLlmMessages } from "../packages/compact/src/phases/synthesize.ts";
import { verifySummary } from "../packages/compact/src/phases/verify.ts";
import { resolveProviderWatchdogMs } from "../packages/compact/src/infra/llm-client.ts";
import { makeTokenEstimator } from "../packages/shared/src/utils/tokens.ts";
import type { LlmMessage, StructuredExtraction } from "../packages/shared/src/types.ts";
import { serializeConversationText } from "../packages/compact/src/infra/ai-messages.ts";
import { SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { ANCHOR_CUSTOM_TYPE, lastAnchorBoundary } from "../packages/shared/src/app/navigation-data.ts";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { registerNavigation } from "../packages/session/src/app/register-navigation.ts";
import { registerAnchorCache } from "../packages/session/src/app/anchor-cache.ts";
import { contextPressure } from "../packages/compact/src/app/background-preparation.ts";
import { loadConfig, resetConfigCache } from "../packages/shared/src/utils/config.ts";
import { SecretScrubber } from "../packages/shared/src/domain/scrub.ts";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearInspectContextMemo, inspectContext, planContextTrim, trimTokens } from "../packages/compact/src/app/context-operations.ts";

const fullConversation: LlmMessage[] = Array.from(
  { length: 2_500 },
  (_, i): LlmMessage[] => [
    {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: "read-" + i,
          name: "read",
          arguments: { path: "/src/file-" + (i % 500) + ".ts" },
        },
      ],
    },
    {
      role: "toolResult",
      toolCallId: "read-" + i,
      content: [{ type: "text", text: "export const value = " + i + ";" }],
    },
  ],
).flat();
// Message count alone hid multi-megabyte tool-result regressions. Include
// distinct file reads, mixed Unicode/log output, failures, and tail evidence.
const largeConversation: LlmMessage[] = Array.from({ length: 500 }, (_, i): LlmMessage[] => [
  { role: "assistant", content: [{ type: "toolCall", id: "large-" + i, name: "read", arguments: { path: "src/file-" + i + ".ts" } }] },
  { role: "toolResult", toolCallId: "large-" + i, toolName: "read", isError: i % 10 === 0,
    content: [{ type: "text", text: ("line " + i + ": ölçüm output value;\n").repeat(1600).slice(0, 40_000) + "END-EVIDENCE-" + i }] },
]).flat();
const incrementalDelta = fullConversation.slice(-100);
const oneMegabyteSummary = "## Goal\n" + "x".repeat(1_000_000);
const longDotlessToken = "x".repeat(24_000);
const longLeadingDotToken = ".a" + "x".repeat(24_000);
const longUnicodePath = "é".repeat(16_000) + "/Auth.ts";
const deepSlashPath = "a/".repeat(8_000) + "Auth.ts";
const collidingPaths = Array.from(
  { length: 500 },
  (_, i) => "packages/p" + i + "/src/index.ts",
);
const estimator = makeTokenEstimator("openai", "benchmark");
const verificationFiles = Array.from(
  { length: 500 },
  (_, index) => "packages/p" + index + "/src/index.ts",
);
const verificationExtraction: StructuredExtraction = {
  modifiedFiles: verificationFiles.map((path, index) => ({
    path,
    toolCalls: 1,
    lastModifiedIndex: index,
  })),
  readFiles: [],
  deletedFiles: [],
  errors: [],
  decisions: [],
  constraints: [],
  topics: [],
  timeline: [],
  mainGoal: "Refactor package entry points",
  lastUserMessages: [],
  lastErrors: [],
  messageCount: 1_000,
};
const verificationSummary = [
  "## Goal\nRefactor package entry points",
  "## Progress\n### Done\n- Updated 500 package entry points\n### In Progress\n- nothing\n### Blocked\n- nothing",
  "## Files Modified\n" +
    verificationFiles.map((path) => "- " + path).join("\n"),
  "## Critical Context\n- none",
].join("\n");
let sink = 0;

// Automatic hygiene plans a trim at every enabled turn_end: 120 read results of ~20 KB,
// a third of them edited later (superseded ordering), SHA-256 per chosen output.
const trimBranch = (() => {
  const session = SessionManager.inMemory("/bench");
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const assistant = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage =>
    ({ role: "assistant", content, api: "anthropic-messages", provider: "bench", model: "bench", stopReason, timestamp: 1, usage });
  const text = "line lorem ipsum dolor sit amet consectetur adipiscing\n".repeat(400);
  for (let i = 0; i < 120; i++) {
    session.appendMessage({ role: "user", content: "step " + i, timestamp: 1 });
    session.appendMessage(assistant([{ type: "toolCall", id: "read-" + i, name: "read", arguments: { path: "src/f" + (i % 40) + ".ts" } }], "toolUse"));
    session.appendMessage({ role: "toolResult", toolCallId: "read-" + i, toolName: "read", content: [{ type: "text", text }], isError: false, timestamp: 1 });
    if (i % 3 === 0) {
      session.appendMessage(assistant([{ type: "toolCall", id: "edit-" + i, name: "edit", arguments: { path: "src/f" + (i % 40) + ".ts", oldText: "a", newText: "b" } }], "toolUse"));
      session.appendMessage({ role: "toolResult", toolCallId: "edit-" + i, toolName: "edit", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 1 });
    }
    session.appendMessage(assistant([{ type: "text", text: "done " + i }], "stop"));
  }
  return session.getBranch();
})();
const trimPlan = planContextTrim(trimBranch);
// An anchor mid-branch and a held leaf well before the tip, so the prefix-bounded scan is what gets timed.
const anchorBranch = [
  ...trimBranch.slice(0, 300),
  { type: "custom_message", id: "bench-anchor", parentId: trimBranch[299]!.id, timestamp: trimBranch[299]!.timestamp, customType: ANCHOR_CUSTOM_TYPE,
    content: "anchor", display: true, details: { anchor: { name: "bench", summary: "s" } } } as unknown as SessionEntry,
  ...trimBranch.slice(300),
];
const HELD_LEAF_INDEX = 400;

// loadConfig() reads HOME at call time: point it at a throwaway settings file so the bench never touches the real one.
process.env.HOME = mkdtempSync(join(tmpdir(), "sc-bench-"));
mkdirSync(join(process.env.HOME, ".pi", "agent"), { recursive: true });
writeFileSync(join(process.env.HOME, ".pi", "agent", "settings.json"), JSON.stringify({ smartCompact: { contextNavigationEnabled: true } }));
resetConfigCache();

// Footer and context pressure run on every `context` event and turn_end; the anchor sits near the start so the scan is long.
const footerConfig = { ...loadConfig(), contextNavigationEnabled: true };
const footerSession = (() => {
  const session = SessionManager.inMemory("/bench");
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  for (let i = 0; i < 2_500; i++) {
    session.appendMessage({ role: "user", content: "step " + i, timestamp: 1 });
    session.appendMessage({ role: "assistant", content: [{ type: "text", text: "done " + i }], api: "anthropic-messages", provider: "bench", model: "bench", stopReason: "stop", timestamp: 1, usage });
    if (i === 50) session.appendCustomMessageEntry(ANCHOR_CUSTOM_TYPE, "anchor", true, { anchor: { name: "bench", summary: "s" } });
  }
  return session;
})();
const footerBranch = footerSession.getBranch();
const footerHandlers: Record<string, (event: unknown, ctx: unknown) => void> = {};
const noop = () => undefined;
const footerPi = new Proxy({ on: (name: string, handler: (event: unknown, ctx: unknown) => void) => { footerHandlers[name] = handler; }, getActiveTools: () => [] }, {
  get: (target, key) => (target as Record<string | symbol, unknown>)[key] ?? noop,
});
const footerCtx = {
  hasUI: true, ui: { setStatus: noop },
  model: { provider: "anthropic", id: "bench", contextWindow: 200_000 },
  getContextUsage: () => ({ tokens: 90_000, contextWindow: 200_000, percent: 45 }),
  sessionManager: footerSession,
};
registerNavigation(footerPi as never, { config: () => footerConfig, contextPressure: (ctx) => contextPressure(ctx as never, footerConfig) });

// One Anthropic request of 1,000 turns; the anchor is a user block near the start, so the backwards locate scan is long.
const anchorPayload = (() => {
  const messages: Array<{ role: string; content: unknown[] }> = [];
  for (let i = 0; i < 1_000; i++) {
    messages.push({ role: "user", content: i === 100
      ? [{ type: "text", text: "anchor" }]
      : [{ type: "text", text: "user turn " + i }, { type: "tool_result", tool_use_id: "t" + i, content: [{ type: "text", text: "x".repeat(2_000) }] }] });
    messages.push({ role: "assistant", content: [{ type: "text", text: "reply " + i + " " + "y".repeat(2_000) }] });
  }
  (messages.at(-2)!.content.at(-1) as Record<string, unknown>).cache_control = { type: "ephemeral" };
  return { system: [{ type: "text", text: "system" }], tools: [{ name: "t", input_schema: {} }], messages };
})();
const anchorCacheHandlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
registerAnchorCache({ on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => { anchorCacheHandlers[name] = handler; } } as never, { config: () => footerConfig });
const anchorCacheCtx = { model: { provider: "anthropic" }, sessionManager: { getBranch: () => footerBranch } };

// A 1 MB tool output with a few hundred emails, card-like and phone-like numbers.
const scrubText = "2026-12-05T12:00:01Z INFO req=4111111111111111 user=jane.doe@example.com tel +90 532 123 45 67 took 12ms path=/srv/app/file.ts\n".repeat(8_200).slice(0, 1_000_000);

interface Benchmark {
  name: string;
  iterations: number;
  run: () => void;
}

interface Measurement {
  medianMs: number;
  p95Ms: number;
  opsPerSec: number;
}

const P95_LIMIT_MS: Record<string, number> = {
  "incremental hit (legacy full index)": 5,
  "incremental hit (optimized)": 3,
  "prune 5k messages": 30,
  "prune 20MB tool history": 1_000,
  "extract 20MB tool history": 1_000,
  "serialize 20MB backup text": 250,
  "chunk + bound 5k messages": 40,
  "parse 1MB canonical summary": 5,
  "scan 24k dotless file-ref token": 5,
  "scan 24k leading-dot file-ref token": 5,
  "index 16k unicode path": 20,
  "index 8k-segment path ownership": 20,
  "unique needles across 500 paths": 2,
  "verify 500 grounded paths": 50,
  "resolve provider watchdog profile": 0.1,
  "plan trim over 120 archived reads": 25,
  "price a held trim over 120 archived reads": 25,
  "inspect trim branch (cold)": 10,
  "anchor boundary compare (held trim)": 10,
  "footer + context pressure over 5k entries": 2,
  "anchor cache over 1k-turn payload": 3,
  "loadConfig (cached)": 0.05,
  "scrub 1MB tool output (PII off)": 60,
  "scrub 1MB tool output (PII on)": 100,
};

const benchmarks: Benchmark[] = [
  { name: "prune 20MB tool history", iterations: 1, run: () => { sink += pruneRedundant(largeConversation).messages.length; } },
  { name: "extract 20MB tool history", iterations: 1, run: () => { sink += extractStructured(largeConversation, PROFILES.balanced).messageCount; } },
  { name: "serialize 20MB backup text", iterations: 1, run: () => {
    const transcript = serializeConversationText(largeConversation);
    if (!transcript.endsWith("END-EVIDENCE-499")) throw new Error("Backup tail lost");
    sink += transcript.length;
  } },
  {
    name: "incremental hit (legacy full index)",
    iterations: 20,
    run: () => {
      sink += buildToolCallIndex(fullConversation).size;
      const deltaIndex = buildToolCallIndex(incrementalDelta);
      sink += extractStructured(
        incrementalDelta,
        PROFILES.balanced,
        deltaIndex,
      ).messageCount;
    },
  },
  {
    name: "incremental hit (optimized)",
    iterations: 20,
    run: () => {
      const deltaIndex = buildToolCallIndex(incrementalDelta);
      sink += extractStructured(
        incrementalDelta,
        PROFILES.balanced,
        deltaIndex,
      ).messageCount;
    },
  },
  {
    name: "prune 5k messages",
    iterations: 5,
    run: () => {
      sink += pruneRedundant(fullConversation).messages.length;
    },
  },
  {
    name: "chunk + bound 5k messages",
    iterations: 5,
    run: () => {
      sink += chunkLlmMessages(
        fullConversation,
        [],
        PROFILES.balanced,
        estimator,
      ).length;
    },
  },
  {
    name: "parse 1MB canonical summary",
    iterations: 5,
    run: () => {
      sink += parseSummary(oneMegabyteSummary).sections[0]?.body.length ?? 0;
    },
  },
  {
    name: "scan 24k dotless file-ref token",
    iterations: 20,
    run: () => {
      sink += extractFileRefs(longDotlessToken).length;
    },
  },
  {
    name: "scan 24k leading-dot file-ref token",
    iterations: 20,
    run: () => {
      sink += extractFileRefs(longLeadingDotToken).length;
    },
  },
  {
    name: "index 16k unicode path",
    iterations: 5,
    run: () => {
      sink += buildKnownPathReferenceIndex([longUnicodePath]).boundarySuffixes.size;
    },
  },
  {
    name: "index 8k-segment path ownership",
    iterations: 5,
    run: () => {
      sink += buildPathNeedleOwnershipIndex([deepSlashPath]).counts.size;
    },
  },
  {
    name: "unique needles across 500 paths",
    iterations: 20,
    run: () => {
      sink += buildUniquePathNeedles(
        collidingPaths[250],
        collidingPaths,
      ).length;
    },
  },
  {
    name: "verify 500 grounded paths",
    iterations: 1,
    run: () => {
      sink += verifySummary(verificationSummary, verificationExtraction).score;
    },
  },
  {
    name: "resolve provider watchdog profile",
    iterations: 1_000,
    run: () => {
      sink += resolveProviderWatchdogMs("kimi-coding", 8_192);
    },
  },
  {
    name: "plan trim over 120 archived reads",
    iterations: 5,
    run: () => {
      const plan = planContextTrim(trimBranch);
      if (plan.entries.length !== 33 || plan.superseded !== 32) throw new Error("Trim plan changed shape: " + plan.entries.length + "/" + plan.superseded);
      sink += plan.savedChars;
    },
  },
  {
    name: "inspect trim branch (cold)",
    iterations: 5,
    run: () => {
      clearInspectContextMemo();
      sink += inspectContext(trimBranch, "bench-cold").references.size;
    },
  },
  {
    name: "anchor boundary compare (held trim)",
    iterations: 20,
    run: () => {
      const boundary = lastAnchorBoundary(anchorBranch);
      if (boundary !== "bench-anchor" || lastAnchorBoundary(anchorBranch, HELD_LEAF_INDEX + 1) !== boundary) throw new Error("Anchor boundary changed");
      sink += 1;
    },
  },
  { name: "footer + context pressure over 5k entries", iterations: 10, run: () => { footerHandlers.context!({}, footerCtx); sink += 1; } },
  { name: "anchor cache over 1k-turn payload", iterations: 10, run: () => {
    if (!anchorCacheHandlers.before_provider_request!({ payload: anchorPayload }, anchorCacheCtx)) throw new Error("Anchor cache left the payload alone");
    sink += 1;
  } },
  { name: "loadConfig (cached)", iterations: 1_000, run: () => { sink += loadConfig().maxContextTokens ?? 0; } },
  { name: "scrub 1MB tool output (PII off)", iterations: 1, run: () => { sink += new SecretScrubber(true, false).scrubText(scrubText).value.length; } },
  { name: "scrub 1MB tool output (PII on)", iterations: 1, run: () => { sink += new SecretScrubber(true, true).scrubText(scrubText).value.length; } },
  // Below pressure, every enabled turn_end also estimates the saved and rebuilt tail tokens.
  {
    name: "price a held trim over 120 archived reads",
    iterations: 5,
    run: () => {
      const economics = trimTokens(trimBranch, trimPlan.entries, "anthropic", "claude-bench");
      if (!economics || economics.savedTokens <= 0) throw new Error("Trim economics unavailable");
      sink += economics.tailTokens;
    },
  },
];

function percentile(sorted: number[], ratio: number): number {
  return (
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * ratio))] ?? 0
  );
}

function measure(benchmark: Benchmark): Measurement {
  for (let i = 0; i < 5; i++) benchmark.run();
  const samples: number[] = [];
  for (let sample = 0; sample < 25; sample++) {
    const start = performance.now();
    for (let i = 0; i < benchmark.iterations; i++) benchmark.run();
    samples.push((performance.now() - start) / benchmark.iterations);
  }
  samples.sort((a, b) => a - b);
  const medianMs = percentile(samples, 0.5);
  return {
    medianMs: Number(medianMs.toFixed(3)),
    p95Ms: Number(percentile(samples, 0.95).toFixed(3)),
    opsPerSec: Math.round(1_000 / medianMs),
  };
}

console.log(
  "pi-smart-compact hot-path benchmark (5,000 messages, 100-message delta, 20MB tool history)",
);
const measurements = benchmarks.map((benchmark) => ({
  name: benchmark.name,
  ...measure(benchmark),
}));
console.table(measurements);
// A case without a limit must fail: an undefined limit made every comparison false.
const regressions = measurements.filter(
  (result) => !(result.name in P95_LIMIT_MS) || result.p95Ms > P95_LIMIT_MS[result.name]!,
);
if (regressions.length) {
  throw new Error(
    "Hot-path benchmark regression: " +
      regressions
        .map(
          (result) =>
            result.name +
            " p95=" +
            result.p95Ms +
            "ms > " +
            P95_LIMIT_MS[result.name] +
            "ms",
        )
        .join("; "),
  );
}
