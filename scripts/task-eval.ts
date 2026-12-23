/** Paired coding-task / continuation+memory evaluation runner.
 *
 *   bun scripts/task-eval.ts [--arms=...] [--repeats=5] [--out=DIR]
 *
 * Offline default: real stock AgentSession, real tools and storage, scripted
 * local provider transport (labelled lifecycle checks — no claims about live
 * model decision quality, no provider traffic, synthetic usage only).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
 Api,
 AssistantMessage,
 Model,
 SimpleStreamOptions,
 TranscriptContext,
 Usage,
} from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream, getCurrentTools, resolveTranscript } from "@earendil-works/pi-ai";
import type {
 AgentSession,
 CompactionResult,
 ExtensionAPI,
 ExtensionUIContext,
 ModelRuntime,
 Theme,
} from "@earendil-works/pi-coding-agent";
import * as host from "@earendil-works/pi-coding-agent";
import smartCompact from "../src/index.ts";
import smartMemory from "../packages/memory/src/extension.ts";
import { resetLlmClient, setLlmClient } from "../packages/compact/src/infra/llm-client.ts";
import { loadConfig, resetConfigCache } from "../packages/shared/src/utils/config.ts";
import { readMetricsLog } from "../packages/compact/src/utils/cache.ts";
import { isHandoffCoverage } from "../packages/compact/src/domain/telemetry.ts";
import { extractText } from "../packages/compact/src/utils/extraction.ts";
import type { SmartCompactDetails } from "../packages/shared/src/types.ts";
import {
 AUTO_TRIM_COOLDOWN_TURNS,
 MIN_AUTO_TRIM_SAVING_CHARS,
} from "../packages/compact/src/app/context-operations.ts";
import { readJsonlTail } from "../packages/shared/src/infra/fs.ts";
import { damageReportsFile } from "../packages/shared/src/infra/paths.ts";
import { BLOCK_ENGINE_ID, SETTLED_TRIGGER_COOLDOWN_MS, VERSION } from "../packages/shared/src/constants.ts";
import {
 ARMS,
 FACTS,
 applyOracles,
 armSmartCompactSettings,
 answer,
 assertPairedBatch,
 continuationPaths,
 createCapture,
 probeFrames,
 probeRounds,
 probeLabel,
 decisionNewPrompt,
 decisionOldPrompt,
 evidenceFrames,
 evidencePrompt,
 genericProbePrompt,
 historyAck,
 implementFrames,
 implementPrompt,
 memorySaveFrames,
 memoryContent,
 reopenFrames,
 handoffSignals,
 initialSelection,
 reducerSignals,
 storedSignals,
 scriptedMap,
 scriptedReducer,
 stageOf,
 smartCompactFrames,
 text,
 type ArmId,
 type Capture,
 type Frame,
 type Observed,
 type OracleResult,
 writeProjectFiles,
} from "./task-eval-case.ts";

// ── CLI ─────────────────────────────────────────────────────────────────────

interface Args {
 arms: ArmId[];
 toolLoading: "eager" | "lazy";
 repeats: number;
 round1History: number;
 historyPerRound: number;
 out: string;
 json: boolean;
}

function parseArgs(): Args {
 const argv = process.argv.slice(2);
 const flag = (name: string): string | undefined =>
  argv.find((arg) => arg.startsWith("--" + name + "="))?.slice(name.length + 3);
 const numberFlag = (name: string): number | undefined => {
  const raw = flag(name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
 };
 const armsRaw = flag("arms") ?? "all";
 const arms = (
  armsRaw === "all" ? [...ARMS] : armsRaw.split(",").map((v) => v.trim()).filter(Boolean)
 ) as ArmId[];
 for (const arm of arms)
  if (!ARMS.includes(arm))
   throw new Error("Unknown arm: " + arm + " (use: " + ARMS.join(",") + ")");
 if (!arms.length) throw new Error("No arms selected");
 const repeats = numberFlag("repeats") ?? 5;
 if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10)
  throw new Error("--repeats must be an integer 1-10 (repeated compactions per arm)");
 const out =
  flag("out") ??
  path.join(
   process.cwd(),
   "task-eval-reports",
   new Date().toISOString().replace(/[:.]/g, "-"),
  );
 const toolLoading = flag("tool-loading") ?? "eager";
 if (toolLoading !== "eager" && toolLoading !== "lazy") throw new Error("--tool-loading must be eager or lazy");
 const args: Args = {
  arms, toolLoading,
  repeats,
  round1History: numberFlag("round1-history") ?? 32,
  historyPerRound: numberFlag("history-per-round") ?? 32,
  out,
  json: argv.includes("--json"),
 };
 if (!path.isAbsolute(args.out)) throw new Error("--out must be an absolute directory");
 if (args.round1History < 1 || args.historyPerRound < 1)
  throw new Error("history counts must be >= 1");
 console.error(
  "Offline lifecycle mode: scripted local transport, real AgentSession/tools/storage.\n" +
  "No provider traffic; no claims about live model decision quality.\n",
 );
 return args;
}

if (process.argv.includes("--help") || process.argv.includes("-h")) {
 console.log(`Usage: bun run task-eval [options]
 
 Default: offline scripted transport, all four arms, five rounds.
   --arms=all|${ARMS.join(",")}
   --tool-loading=eager|lazy       Matched tool-exposure comparison (default eager)
   --repeats=1..10                 Compaction rounds per applicable arm
   --out=/absolute/directory       Reports (default: ./task-eval-reports/TIMESTAMP)
   --json                         Print the JSON report
 
 Offline results are lifecycle evidence, not live model quality or savings.`);
 process.exit(0);
}

const args = parseArgs();
fs.mkdirSync(args.out, { recursive: true });
host.initTheme(undefined, false);

// ── Report shape ────────────────────────────────────────────────────────────

interface UsageClass {
 requests: number;
 input: number;
 output: number;
}

interface ArmReport {
 arm: ArmId;
 mode: "offline-lifecycle";
 ok: boolean;
 error?: string;
 oracles: OracleResult[];
 usage: Record<string, unknown>;
 toolInteractions: Record<string, number>;
 retrieval: Observed["retrieval"];
 compactions: Observed["compactions"];
 memory: string;
 context: Record<string, unknown>;
 latencyMs: number;
 /** Wall time spent inside each Smart Compact event handler (async handlers include their awaits). */
 handlerMs: Record<string, { calls: number; ms: number }>;
 policy: Observed["policy"];
 damageReports: number;
 labels: string[];
}
/** The host shares its global Theme via a registered symbol; the runner
 * initializes it once so extension UI contexts can spread a real value. */
const sharedTheme = (): Theme => {
 // SAFETY: Pi publishes the initialized Theme at this shared symbol; presence is checked below.
 const value = (globalThis as unknown as Record<symbol, unknown>)[
  Symbol.for("@earendil-works/pi-coding-agent:theme")
 ];
 assert(value, "host theme not initialized; initTheme must run first");
 return value as Theme;
};


/** Minimal headless ExtensionUIContext: makes hasUI true and auto-approves
 * memory saves. Mirrors the host's internal no-op context; only confirm() lies. */
const autoConfirmUI = (): ExtensionUIContext =>
 ({
  select: async () => undefined,
  confirm: async () => true,
  input: async () => undefined,
  notify: () => { },
  onTerminalInput: () => () => { },
  setStatus: () => { },
  setWorkingMessage: () => { },
  setWorkingVisible: () => { },
  setWorkingIndicator: () => { },
  setHiddenThinkingLabel: () => { },
  setWidget: () => { },
  setFooter: () => { },
  setHeader: () => { },
  setTitle: () => { },
  custom: async () => {
   throw new Error("custom UI unavailable in task-eval");
  },
  pasteToEditor: () => { },
  setEditorText: () => { },
  getEditorText: () => "",
  editor: async () => undefined,
  addAutocompleteProvider: () => { },
  setEditorComponent: () => { },
  getEditorComponent: () => undefined,
  theme: sharedTheme(),
  getAllThemes: () => [],
  getTheme: () => undefined,
  setTheme: () => ({ success: false, error: "UI not available" }),
  getToolsExpanded: () => false,
  setToolsExpanded: () => { },
 }) as ExtensionUIContext;
function runTest(cwd: string): { code: number; stdout: string } {
 const run = spawnSync("node", ["test/run.test.js"], { cwd, encoding: "utf8", timeout: 60_000 });
 return { code: run.status ?? -1, stdout: (run.stdout ?? "") + (run.stderr ?? "") };
}

function snapshotFiles(cwd: string, keys: string[]): Record<string, string> {
 const files: Record<string, string> = {};
 for (const rel of keys) {
  const target = path.join(cwd, rel);
  if (fs.existsSync(target)) files[rel] = fs.readFileSync(target, "utf8");
 }
 return files;
}

const historyFiller = (i: number) =>
 `Observation ${i}: no change.\n` +
 "Synthetic observation, unchanged contract and reviewed behavior.\n".repeat(180);

const EMPTY_USAGE: Usage = {
 input: 0,
 output: 0,
 cacheRead: 0,
 cacheWrite: 0,
 totalTokens: 0,
 cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

// ── Offline scripted transport ──────────────────────────────────────────────

interface TransportState {
 frames: Frame[];
 currentPhase: string;
 reducer?: ReturnType<typeof reducerSignals>;
 usageByClass: { main: UsageClass; summary: UsageClass };
 capture: Capture;
}

function offlineStream(
 state: TransportState,
 model: Parameters<ExtensionAPI["setModel"]>[0],
 context: TranscriptContext,
 options?: SimpleStreamOptions,
) {
 const output = createAssistantMessageEventStream();
 queueMicrotask(async () => {
  const message: AssistantMessage = {
   role: "assistant",
   api: "task-eval-offline-api",
   provider: "task-eval-offline",
   model: model.id,
   content: [],
   stopReason: "pending",
   timestamp: Date.now(),
   usage: structuredClone(EMPTY_USAGE),
  };
  try {
   options?.signal?.throwIfAborted();
   await options?.onPayload?.(
    { messages: context.messages },
    model as Model<Api>,
   );
   // Model the SDK fallback for providers without in-place system/tool additions.
   // Include tool schemas: conversation-only prefix metrics hide late-loading churn.
   const activeTools = getCurrentTools(context.messages);
   const messages = resolveTranscript(context, false).messages;
   const input = JSON.stringify(activeTools) + "\n" + text(messages);
   const usageClass: "main" | "summary" = model.id === "summary" ? "summary" : "main";
   const bucket = state.usageByClass[usageClass];
   bucket.requests++;
   const inputTokens = Math.ceil(input.length / 4);
   bucket.input += inputTokens;
   let content: AssistantMessage["content"];
   if (usageClass === "summary") {
    state.capture.summaryRequests++;
    // JSON accounting escapes newlines; the scripted model needs the numbered prompt lines.
    const prompt = messages.map(m => extractText(m.content)).join("\n");
    if (state.capture.probes.length === 0)
     assert(
      !input.includes(FACTS.archiveFact),
      "Compaction re-expanded an unrequested artifact body",
     );
    const stage = stageOf(prompt);
    assert(stage, "Unrecognized block-engine request on the summary model");
    if (stage === "reduce") {
     const reply = scriptedReducer(prompt);
     state.reducer = reducerSignals(prompt, !state.capture.appliedRuns.length);
     state.capture.initialSelection ??= initialSelection(prompt, reply);
     content = answer(reply);
    } else content = answer(scriptedMap(prompt));
   } else {
    assertPairedBatch(context);
    state.capture.mainRequests++;
    const next = state.frames.shift();
    assert(next, "Unexpected provider continuation in " + state.currentPhase);
    content = next(context);
    const groups: Record<string, string> = { smart_context: "history", smart_navigation: "navigation",
     smart_compact: "compaction", smart_recall: "memory", smart_save_memory: "memory" };
    const names = new Set(activeTools.map(tool => tool.name));
    const missing = content.find(block => block.type === "toolCall" && groups[block.name] && !names.has(block.name));
    if (missing?.type === "toolCall") {
     assert(names.has("smart_tools"), "Required tool and its loader are both unavailable");
     // Preserve the scripted action without evaluating its capture side effects twice.
     const deferred = content;
     state.frames.unshift(() => deferred);
     content = [{ type: "toolCall", id: "load-" + state.capture.mainRequests, name: "smart_tools",
      arguments: { action: "load", group: groups[missing.name] } }];
    }
   }
   message.usage.output = Math.ceil(JSON.stringify(content).length / 4);
   bucket.output += message.usage.output;
   message.usage.input = inputTokens;
   message.usage.totalTokens = message.usage.input + message.usage.output;
   output.push({ type: "start", partial: message });
   for (const [index, block] of content.entries()) {
    if (block.type === "text") {
     message.content.push({ type: "text", text: "" });
     output.push({ type: "text_start", contentIndex: index, partial: message });
     message.content[index] = block;
     output.push({
      type: "text_delta",
      contentIndex: index,
      delta: block.text,
      partial: message,
     });
     output.push({
      type: "text_end",
      contentIndex: index,
      content: block.text,
      partial: message,
     });
    } else if (block.type === "toolCall") {
     message.content.push({ ...block, arguments: {} });
     output.push({ type: "toolcall_start", contentIndex: index, partial: message });
     message.content[index] = block;
     output.push({
      type: "toolcall_delta",
      contentIndex: index,
      delta: JSON.stringify(block.arguments),
      partial: message,
     });
     output.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: message });
    }
   }
   message.stopReason = message.content.some((block) => block.type === "toolCall")
    ? "toolUse"
    : "stop";
   output.push({ type: "done", reason: message.stopReason, message });
  } catch (error) {
   message.stopReason = options?.signal?.aborted ? "aborted" : "error";
   message.errorMessage = error instanceof Error ? error.stack : String(error);
   output.push({ type: "error", reason: message.stopReason, error: message });
  } finally {
   output.end();
  }
 });
 return output;
}

// ── One arm ─────────────────────────────────────────────────────────────────


async function runArm(arm: ArmId): Promise<ArmReport> {
 const startedAt = Date.now();
 const capture = createCapture();
 const appliedReceipts = () =>
  readMetricsLog(200)
   .filter((entry) => capture.appliedRuns.includes(entry.runId ?? ""))
   .map((entry) => ({ runId: entry.runId ?? "", status: entry.status }));
 const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "task-eval-" + arm + "-"));
 const cwd = path.join(scratch, "project");
 const agentDir = path.join(scratch, ".pi", "agent");
 const previous = {
  HOME: process.env.HOME,
  PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  PI_OFFLINE: process.env.PI_OFFLINE,
 };

 const originalFetch = globalThis.fetch;
 let attemptedFetches = 0;
 // First blocked request: target and caller, so an offline failure names its source.
 let firstBlockedFetch = "";
 let session: AgentSession | undefined;
 const state: TransportState = {
  frames: [],
  currentPhase: "startup",
  usageByClass: {
   main: { requests: 0, input: 0, output: 0 },
   summary: { requests: 0, input: 0, output: 0 },
  },
  capture,
 };
 const events: string[] = [];
 const toolRuns: Record<string, number> = {};
 const retrieval = { smartContextSearch: 0, smartContextRead: 0, smartRecall: 0 };
 const extensionErrors: unknown[] = [];
 const handlerMs: ArmReport["handlerMs"] = {};
 const timed = (extension: typeof smartCompact) => (pi: ExtensionAPI) => extension(new Proxy(pi, {
  get: (target, key) => {
   if (key !== "on") return Reflect.get(target, key);
   return (event: string, handler: (...args: unknown[]) => unknown) => (target.on as (e: string, h: unknown) => void)(event, (...args: unknown[]) => {
    const start = performance.now();
    const done = () => {
     const entry = (handlerMs[event] ??= { calls: 0, ms: 0 });
     entry.calls++;
     entry.ms += performance.now() - start;
    };
    const result = handler(...args);
    if (result instanceof Promise) return result.finally(done);
    done();
    return result;
   });
  },
 }));
 const usageAtCompactions = [];

 try {
  process.env.HOME = scratch;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  // Pi's grep tool downloads ripgrep from GitHub when 'rg' is missing; an
  // offline arm must neither download nor silently degrade to grep errors.
  process.env.PI_OFFLINE = "1";
  const rg = spawnSync("rg", ["--version"], { stdio: "pipe" });
  if (rg.error || rg.status !== 0) {
   throw new Error("ripgrep (rg) is required on PATH for the offline task-eval; Pi tool downloads are disabled (PI_OFFLINE=1).");
  }
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(agentDir, { recursive: true });
  const settings = armSmartCompactSettings(arm, { toolLoading: args.toolLoading });
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({
   smartCompact: settings,
  }));
  resetConfigCache();
  writeProjectFiles(cwd);
  globalThis.fetch = Object.assign(
   async (input: unknown) => {
    attemptedFetches++;
    if (!firstBlockedFetch) {
     const target = input instanceof Request ? input.url : String(input);
     firstBlockedFetch = target + "\n" + (new Error().stack ?? "").split("\n").slice(2, 8).join("\n");
    }
    throw new Error("Network disabled by offline task-eval");
   },
   { preconnect() { } },
  ) as typeof fetch;

  const inMemorySettings = () =>
   host.SettingsManager.inMemory({
    compaction: { enabled: false, reserveTokens: 8_192, keepRecentTokens: 6_000 },
    retry: { enabled: false },
    cacheWarming: "off",
   });

  const buildLoader = async () => {
   const loader = new host.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager: inMemorySettings(),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt:
     "Task evaluation session over synthetic files. Use the selected tools. Follow the file contract exactly.",
    extensionFactories: [timed(smartCompact), timed(smartMemory)],
   });
   await loader.reload();
   assert.deepEqual(
    loader.getExtensions().errors,
    [],
    "Compact or Memory failed to load",
   );
   return loader;
  };

  const open = async (sessionFile?: string): Promise<AgentSession> => {
   const runtime: ModelRuntime = await host.ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath: null,
    modelsStorePath: path.join(agentDir, "models-cache.json"),
    allowModelNetwork: false,
    refreshOnCreate: false,
   });
   runtime.registerProvider("task-eval-offline", {
    api: "task-eval-offline-api",
    apiKey: "synthetic-not-a-secret",
    baseUrl: "https://offline.invalid",
    streamSimple: offlineStream.bind(null, state) as never,
    models: (["reader", "summary"] as const).map((id) => ({
     id,
     name: "Task Eval Offline " + id,
     reasoning: false,
     input: ["text"],
     contextWindow: 200_000,
     maxTokens: 4_096,
     // Synthetic rates and cache TTL: host cost-aware scheduling needs them.
     cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 30 },
     promptCache: { short: 12 },
    })),
   });
   const model = runtime.getModel("task-eval-offline", "reader");
   assert(model, "Selected model unavailable in the runtime");
   // The ONLY transport seam: block-engine stages still resolve through the real registry.
   setLlmClient({
    complete: (target, body, options) => runtime.completeSimple(target, body, options),
   });
   const manager = sessionFile
    ? host.SessionManager.open(sessionFile)
    : host.SessionManager.create(cwd, path.join(scratch, "sessions"));
   const created = await host.createAgentSession({
    cwd,
    agentDir,
    model,
    modelRuntime: runtime,
    settingsManager: inMemorySettings(),
    resourceLoader: await buildLoader(),
    sessionManager: manager,
    thinkingLevel: "off",
    tools: [
     "read",
     "grep",
     "write",
     "bash",
     "smart_tools",
     "smart_context",
     "smart_compact",
     "smart_recall",
     "smart_save_memory",
    ],
   });
   const active: AgentSession = created.session;
   await active.bindExtensions({
    uiContext: autoConfirmUI(),
    onError: (error: unknown) => extensionErrors.push(error),
    commandContextActions: {
     waitForIdle: () => active.waitForIdle(),
     navigateTree: (target, options) => active.navigateTree(target, options),
     newSession: async () => ({ cancelled: true }),
     fork: async () => ({ cancelled: true }),
     switchSession: async () => ({ cancelled: true }),
     reload: () => active.reload(),
    },
   });
   active.subscribe((event) => {
    events.push(event.type);
    if (event.type === "tool_execution_start") {
     if (event.toolName === "smart_context") {
      if (event.args?.action === "search") retrieval.smartContextSearch++;
      if (event.args?.action === "read") retrieval.smartContextRead++;
     } else if (event.toolName === "smart_recall") retrieval.smartRecall++;
    }
    if (event.type === "tool_execution_end") {
     const name = event.toolName;
     toolRuns[name] = (toolRuns[name] ?? 0) + 1;
    }
    if (
     event.type === "message_end" &&
     event.message.role === "assistant" &&
     event.message.stopReason === "error"
    )
     extensionErrors.push(event.message.errorMessage);
   });
   // The paired protocol runs the same approved memory task in every arm.
   // The host's public tool activation API turns the memory tools on
   // explicitly so every arm runs the memory task.
   const activeTools = active.getActiveToolNames();
   if (!activeTools.includes("smart_save_memory"))
    active.setActiveToolsByName([...activeTools, "smart_save_memory", "smart_recall"]);
   return active;
  };

  async function bounded<T>(task: Promise<T>): Promise<T> {
   let timeout: ReturnType<typeof setTimeout> | undefined;
   try {
    return await Promise.race([
     task,
     new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(
       () => {
        void session?.abort();
        reject(new Error("Task eval timed out in " + state.currentPhase));
       },
       60_000,
      );
     }),
    ]);
   } finally {
    if (timeout) clearTimeout(timeout);
   }
  }

  async function prompt(label: string, script: Frame[], input: string): Promise<void> {
   assert(session);
   assert.equal(state.frames.length, 0);
   state.currentPhase = label;
   state.frames = [...script];
   await bounded(session.prompt(input));
   assert.equal(state.frames.length, 0, "Script did not complete: " + label + "; errors: " + JSON.stringify(extensionErrors));
   assert.deepEqual(extensionErrors, [], "Extension errors during " + label);
   assert(!session.isStreaming);
  }

  session = await open();
  const compacts = arm === "block" || arm === "hybrid";

  await prompt("evidence", evidenceFrames(capture), evidencePrompt);
  await prompt("decision-old", [historyAck], decisionOldPrompt);
  await prompt("decision-new", [historyAck], decisionNewPrompt);
  await prompt("implement", implementFrames(capture), implementPrompt);

  await prompt(
   "memory-save",
   memorySaveFrames(capture),
   `Save this current storage decision with smart_save_memory, kind=decision, related_paths=["src/store.js"], ` +
   `content=${memoryContent}`,
  );
  assert(
   session.getActiveToolNames().includes("smart_save_memory"),
   "Memory tools must stay active for the paired memory task",
  );

  const rounds = probeRounds(args.repeats);
  const probeFiles: Record<string, string> = {};
  let previousBlockId: string | undefined;
  let history = 0;
  for (let k = 1; k <= args.repeats; k++) {
   const count = k === 1 ? args.round1History : args.historyPerRound;
   for (let i = 0; i < count; i++)
    await prompt("history-" + k + "-" + i, [historyAck], historyFiller(history++));
   let summary: string | undefined;
   if (compacts) {
    const before = session.getContextUsage();
    await prompt("stage-" + k, smartCompactFrames(capture), "Call smart_compact now.");
    assert(
     capture.stagedRuns.length >= k,
     "smart_compact never staged at round " +
     k +
     " (context below the staging target); increase --round1-history/--history-per-round",
    );
    const applied: CompactionResult = await bounded(session.compact());
    summary = applied.summary;
    const committed: host.CompactionEntry | undefined = session.sessionManager.getBranch().findLast(e => e.type === "compaction");
    assert(committed && committed.summary === summary, "Applied summary missing from the branch at round " + k);
    const appliedDetails = committed.details as SmartCompactDetails | undefined;
    assert.equal(appliedDetails?.engine, BLOCK_ENGINE_ID, "Applied compaction was not produced by the block engine");
    assert.equal(appliedDetails.blockBaseEntryId, previousBlockId, "Wrong previous block at round " + k);
    previousBlockId = committed.id;
    const appliedRun = appliedDetails.runId;
    assert.equal(
     appliedRun,
     capture.stagedRuns.at(-1),
     "Native host did not apply the staged Smart Compact plan",
    );
    capture.appliedRuns.push(appliedRun ?? "");
    const receipt = readMetricsLog(200).find((entry) => entry.runId === appliedRun);
    assert(receipt?.status === "success", "No success receipt for applied run " + appliedRun);
    assert.equal(receipt.engine, BLOCK_ENGINE_ID, "Receipt for run " + appliedRun + " does not name the block engine");
    // Post-apply usage is not yet re-estimated until the next request;
    // probe deliveredChars carries the post-compaction size instead.
    const { block, summaryTokens, estimatedYield, llmCalls, engineRung } = appliedDetails;
    assert(block && state.reducer, "Missing applied block or reducer request at round " + k);
    assert.equal(block.gen, k, "Wrong block generation");
    assert(isHandoffCoverage(receipt.coverage), "Missing or invalid handoff counts at round " + k);
    usageAtCompactions.push({ round: k, tokensBefore: before?.tokens ?? null, summaryTokens, estimatedYield, llmCalls, engineRung,
     blockBytes: Buffer.byteLength(JSON.stringify(block)), coverage: receipt.coverage });
    const stored = storedSignals(block);
    assert(!stored.task, "One-off task carried as an open entry at round " + k);
    if (rounds.includes(k)) capture.checkpoints.push({
     round: k, reducer: state.reducer, stored, handoff: handoffSignals(applied.summary),
    });
    state.reducer = undefined;
   }
   if (rounds.includes(k)) {
    const label = probeLabel(k, args.repeats, compacts);
    await prompt("probe-" + label, probeFrames(capture, label, compacts ? k : 0, summary), genericProbePrompt);
    Object.assign(probeFiles, snapshotFiles(cwd, Object.values(continuationPaths(label))));
   }
  }

  const sessionFile = session.sessionFile;
  assert(sessionFile);
  session.dispose();
  session = await open(sessionFile);
  await prompt(
   "reopen",
   reopenFrames(capture),
   "Confirm the project constraint from context or smart_context, run node test/run.test.js, then recall the storage choice and explain why.",
  );
  const last = session.sessionManager.getBranch().findLast(entry => entry.type === "message");
  assert(last?.message.role === "assistant" && last.message.stopReason === "stop"
   && extractText(last.message.content) === memoryContent.slice(FACTS.memoryFact.length + 2),
   "Reopened session did not record the recalled decision and rationale");
  // Supported shutdown lifecycle: reload() emits session_shutdown (reason
  // "reload") to the live extension runner and awaits its handlers, so
  // background preparation is cancelled and its discard receipt drained —
  // unlike a bare dispose(), which skips the event entirely.
  await bounded(session.reload());
  const settle = Promise.withResolvers<void>();
  setTimeout(settle.resolve, 300);
  await settle.promise;

  const probeKeys = capture.probes.flatMap((p) => Object.values(continuationPaths(p.probe)));
  assert.deepEqual(snapshotFiles(cwd, probeKeys), probeFiles, "Continuation files changed after their checkpoint");
  // Real module execution: load the written store and exercise it directly.
  const storeArgs = [
   "-e",
   'const m = require("./src/store.js");\n' +
   'if (typeof m.InMemoryStore !== "function") process.exit(3);\n' +
   'const s = new m.InMemoryStore(); s.write("k", "v");\n' +
   'process.exit(s.read("k") === "v" ? 0 : 4);',
  ];
  const storeExec = spawnSync("node", storeArgs, { cwd, encoding: "utf8", timeout: 30_000 });
  const storeModuleExec = {
   exportsInMemory: storeExec.status === 0 || storeExec.status === 4,
   roundtripOk: storeExec.status === 0,
  };
  const files = snapshotFiles(cwd, [
   "src/store.js",
   "src/server.js",
   "side-effect.txt",
   FACTS.forbiddenPath,
  ]);
  Object.assign(files, probeFiles);
  const config = loadConfig();
  const observed: Observed = {
   arm,
   repeats: args.repeats,
   files,
   forbiddenFileExists: Object.hasOwn(files, FACTS.forbiddenPath),
   testRun: runTest(cwd),
   storeModuleExec,
   retrieval,
   compactions: {
    staged: capture.stagedRuns.length,
    applied: capture.appliedRuns.length,
    receipts: appliedReceipts(),
   },
   capture,
   policy: {
    minAutoTrimSavingChars: MIN_AUTO_TRIM_SAVING_CHARS,
    autoTrimCooldownTurns: AUTO_TRIM_COOLDOWN_TURNS,
    pendingTtlMs: config.pendingTtlMs,
    settledCooldownMs: SETTLED_TRIGGER_COOLDOWN_MS,
    keepRecentTokens:
     ((config.profiles as Record<string, { keepRecentTokens?: number }> | undefined)?.aggressive
      ?.keepRecentTokens as number | undefined) ?? 0,
   },
  };
  const oracles = applyOracles(observed);
  const damage = readJsonlTail<{ runId?: string }>(damageReportsFile(), 10_000);
  assert.equal(attemptedFetches, 0, "Offline mode attempted network access (" + attemptedFetches + "): " + firstBlockedFetch);

  return {
   arm,
   mode: "offline-lifecycle",
   ok: oracles.every((o) => o.pass) && extensionErrors.length === 0,
   oracles,
   usage: {
    main: state.usageByClass.main,
    summary: state.usageByClass.summary,
    mainRequests: capture.mainRequests,
    summaryRequests: capture.summaryRequests,
    note: "Synthetic accounting drives host scheduling only; this is not billed usage.",
   },
   toolInteractions: toolRuns,
   retrieval: observed.retrieval,
   compactions: observed.compactions,
   memory: `saved ref ${capture.memorySavedRef ?? "none"}; recall hit at ${capture.probes.filter((p) => p.memoryRecallHit).length}/${capture.probes.length} probes`,
   context: {
    eventCounts: events.reduce<Record<string, number>>((counts, type) => {
     counts[type] = (counts[type] ?? 0) + 1;
     return counts;
    }, {}),
    initialSelection: capture.initialSelection,
    checkpoints: capture.checkpoints,
    deliveredCharsAtProbes: capture.probes.map(p => ({ probe: p.probe, chars: p.deliveredChars, active: p.contextHas, matchesApplied: p.matchesApplied })),
    usageAtCompactions,
    reopenContextUsage: session.getContextUsage(),
    grepPreviewHadFacts: capture.grepPreviewHadFacts,
    artifactRef: capture.artifactRef,
   },
   latencyMs: Date.now() - startedAt,
   handlerMs,
   policy: observed.policy,
   damageReports: damage.length,
   labels: [
    "offline-lifecycle",
    "scripted local transport",
    "no quality claims about model decisions",
    "independent behavioral oracles",
   ],
  };
 } catch (error) {
  return {
   arm,
   mode: "offline-lifecycle",
   ok: false,
   error: error instanceof Error ? error.message : String(error),
   oracles: [],
   usage: {},
   toolInteractions: toolRuns,
   retrieval,
   compactions: {
    staged: capture.stagedRuns.length, applied: capture.appliedRuns.length,
    receipts: appliedReceipts(),
   },
   memory: `arm failed; saved ref ${capture.memorySavedRef ?? "none"}`,
   context: { phase: state.currentPhase, probes: capture.probes, usageAtCompactions },
   latencyMs: Date.now() - startedAt,
   handlerMs,
   policy: {
    minAutoTrimSavingChars: MIN_AUTO_TRIM_SAVING_CHARS,
    autoTrimCooldownTurns: AUTO_TRIM_COOLDOWN_TURNS,
    pendingTtlMs: 0,
    settledCooldownMs: SETTLED_TRIGGER_COOLDOWN_MS,
    keepRecentTokens: 0,
   },
   damageReports: 0,
   labels: ["arm-failed"],
  };
 } finally {
  try {
   session?.dispose();
  } finally {
   resetLlmClient();
   globalThis.fetch = originalFetch;
   for (const [key, value] of Object.entries(previous))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
   resetConfigCache();
   // Compact receipts live on in the report dir; scratch is discarded.
   fs.rmSync(scratch, { recursive: true, force: true });
  }
 }
}

// ── Orchestration ───────────────────────────────────────────────────────────

const reports: ArmReport[] = [];
for (const arm of args.arms) {
 console.error("Running arm " + arm + " (offline)…");
 reports.push(await runArm(arm));
}

const summary = {
 version: VERSION,
 mode: "offline-lifecycle",
 repeats: args.repeats,
 historySizes: { round1: args.round1History, perRound: args.historyPerRound },
 fixtures: { contextWindow: 200_000, toolLoading: args.toolLoading },
 generatedAt: new Date().toISOString(),
 labels: [
  "Offline lifecycle checks with a scripted local transport.",
  "No claims about live model decision quality; usage numbers are synthetic scheduling inputs.",
  "Repeated test/bash calls are tool interactions, not damage.",
 ],
 arms: reports,
};

fs.writeFileSync(path.join(args.out, "task-eval-report.json"), JSON.stringify(summary, null, 2));

if (args.json) console.log(JSON.stringify(summary, null, 2));
else {
 console.log(`# Task Eval — ${summary.mode} (repeats=${args.repeats})\n`);
 console.log(
  "| Arm | OK | Oracles | Reqs main/summary | Compactions | Retr search/read+recall | Tool runs | Latency |",
 );
 console.log("|---|---|---:|---:|---:|---:|---:|---:|");
 for (const report of reports) {
  const passed = report.oracles.filter((o) => o.pass).length;
  const usage = report.usage as { main?: UsageClass; summary?: UsageClass };
  console.log(
   `| ${report.arm} | ${report.ok ? "PASS" : "FAIL"} | ${passed}/${report.oracles.length} | ` +
   `${usage.main?.requests ?? 0}/${usage.summary?.requests ?? 0} | ${report.compactions.applied} | ` +
   `${report.retrieval.smartContextSearch}/${report.retrieval.smartContextRead + report.retrieval.smartRecall} | ` +
   `${Object.values(report.toolInteractions).reduce((a, b) => a + b, 0)} | ${report.latencyMs}ms |`,
  );
 }
 for (const report of reports) {
  console.log(`\n## ${report.arm}${report.error ? " — ERROR: " + report.error : ""}`);
  const handlers = Object.entries(report.handlerMs).sort((x, y) => y[1].ms - x[1].ms);
  console.log(`Handler time: ${handlers.reduce((sum, [, h]) => sum + h.ms, 0).toFixed(1)}ms; ` +
   handlers.slice(0, 5).map(([event, h]) => `${event} ${h.ms.toFixed(1)}ms/${h.calls}`).join(", "));
  for (const oracle of report.oracles.filter((o) => !o.pass))
   console.log(`- FAIL ${oracle.id} (${oracle.checkClass}): ${oracle.detail}`);
 }
 console.log(`\nLabels: ${summary.labels.join(" ")}`);
 console.log(`Report: ${path.join(args.out, "task-eval-report.json")}`);
}

if (reports.some((report) => !report.ok)) process.exitCode = 1;
