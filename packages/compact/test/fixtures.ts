import { afterEach, beforeEach } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getKeybindings } from "@earendil-works/pi-tui";
import { resetConfigCache } from "../../shared/src/utils/config.ts";
import type { EngineOptions } from "../src/engine/run.ts";
import { createServices } from "../src/infra/services.ts";
import { makeReaderTokenEstimator, makeTokenEstimator } from "../../shared/src/utils/tokens.ts";
import type { Context } from "@earendil-works/pi-ai";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { CompactionEntry } from "@earendil-works/pi-coding-agent";
import type { TieredRc } from "../src/app/run-context.ts";
import type { CompactionState, LlmMessage, StructuredExtraction } from "../../shared/src/types.ts";

export function makeExtraction(partial: Partial<StructuredExtraction> = {}): StructuredExtraction {
	return {
		modifiedFiles: [],
		readFiles: [],
		deletedFiles: [],
		mediaAttachments: [],
		errors: [],
		decisions: [],
		constraints: [],
		topics: [],
		timeline: [],
		mainGoal: null,
		lastUserMessages: [],
		lastErrors: [],
		messageCount: 0,
		...partial,
	};
}

export function makeState(partial: Partial<CompactionState> = {}): CompactionState {
	return {
		goal: null,
		decisions: [],
		constraints: [],
		modifiedFiles: [],
		readFiles: [],
		deletedFiles: [],
		unresolvedErrors: [],
		resolvedErrors: [],
		openLoops: [],
		topics: [],
		nextActions: [],
		criticalContext: [],
		sessionType: "implementation",
		compactionVersion: "test",
		...partial,
	};
}

// Run context for buildState. `staged: false` omits ctx and the stage flags, as some callers never set them.
// `compactionPlan` in overrides is merged over the default plan; every other override replaces its key.
export function makeBuildStateRc(overrides: Record<string, any> = {}, staged = true): any {
	const services = createServices();
	return {
		...(staged ? { ctx: { cwd: process.cwd() } } : {}),
		extraction: makeExtraction({ messageCount: 2 }),
		finalSummary: "",
		projectId: "build-state-rc",
		continuityScope: { schemaVersion: 2, projectId: "build-state-rc", sessionId: "s" },
		previousState: null,
		factOverrides: [],
		llmMessages: [],
		explorationReport: null,
		config: { pinPaths: [] },
		services,
		estimator: makeTokenEstimator("openai", "test", services.tokenCalibration),
		// buildState prices the final summary in the active reader's domain.
		readerEstimator: makeReaderTokenEstimator({ provider: "openai", id: "test", api: "openai-responses" }, services.tokenCalibration),
		profile: "balanced",
		mode: "balanced",
		method: "eesv",
		chunkCount: 1,
		summaries: [],
		toCompact: [{}, {}],
		convTokens: 1_000,
		totalTokens: 50_000,
		compactTokens: 20_000,
		accTokens: 10_000,
		backupPath: null,
		verified: true,
		verificationGaps: [],
		verificationScore: 100,
		verificationProvenance: {
			initialScore: 100,
			deterministicPatched: [],
			llmPatched: false,
			finalScore: 100,
			remainingGaps: [],
		},
		explorationRounds: 0,
		modelLabel: "openai/test",
		notify: () => {},
		...(staged
			? { stage: "verified" }
			: {}),
		...overrides,
		compactionPlan: {
			keepFrom: 2,
			compactTokens: 20_000,
			retainedTokens: 10_000,
			projectedAfterTokens: 40_000,
			projectedSavedTokens: 10_000,
			projectedYield: 0.2,
			fixedContextTokens: 20_000,
			retentionTargetTokens: 10_000,
			summaryBudgetTokens: 10_000,
			targetAfterTokens: 40_000,
			hardBoundaryAdjusted: false,
			viable: true,
			reason: "viable",
			relaxedSoftBoundaries: [],
			...overrides.compactionPlan,
		},
	};
}

/**
 * A user turn. Provenance and timestamp travel in opts; absent keys stay absent,
 * matching what the per-file factories built.
 */
export function makeUserMessage(
	text: string | Array<{ type: "text"; text: string }>,
	opts?: { customType?: string; timestamp?: number },
): LlmMessage {
	return {
		role: "user",
		content: text,
		...(opts?.customType !== undefined ? { customType: opts.customType } : {}),
		...(opts?.timestamp !== undefined ? { timestamp: opts.timestamp } : {}),
	};
}

/** A single tool call as the model sent it. */
export function makeToolCallMessage(id: string, name: string, args: unknown): LlmMessage {
	return { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] };
}

/**
 * A tool result. `name` stays absent when the caller does not know it;
 * `content` is text or text blocks, as the factories built both.
 */
export function makeToolResultMessage(
	id: string,
	name?: string,
	content: string | Array<{ type: "text"; text: string }> = "",
	isError = false,
): LlmMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		...(name !== undefined ? { toolName: name } : {}),
		isError,
		content,
	};
}

/**
 * An assistant turn: plain text, or the raw tool-call blocks of a model request.
 * One `as unknown as`: the test double omits the host-required api, provider,
 * model and timestamp, and keeps the legacy partial usage the engine tolerates;
 * stopReason and usage may also be absent on the bare text and block forms.
 */
export function makeAssistantMessage(
	content: string | Array<{ type: string; id: string; name: string; arguments: unknown }>,
	opts?: { stopReason?: AssistantMessage["stopReason"]; usage?: unknown },
): AssistantMessage {
	return {
		role: "assistant",
		content: typeof content === "string" ? [{ type: "text", text: content }] : content,
		...(opts?.stopReason !== undefined ? { stopReason: opts.stopReason } : {}),
		...(opts?.usage !== undefined ? { usage: opts.usage } : {}),
	} as unknown as AssistantMessage;
}

/**
 * A test model carrying only what the window math reads (id, provider,
 * contextWindow). One `as unknown as`: the double leaves api/input unset,
 * so readers take the unknown-API path as the old literals did; baseUrl,
 * cost, reasoning, maxTokens and name are unread on these paths.
 */
export function fakeModel(id: string, contextWindow?: number, provider = "test"): Model<Api> {
	return {
		id,
		provider,
		...(contextWindow !== undefined ? { contextWindow } : {}),
	} as unknown as Model<Api>;
}

export function makeLlmExec(id: string, command = "bun test"): LlmMessage {
	return makeToolCallMessage(id, "bash", { command });
}

export function makeLlmResult(id: string, text: string, isError = false): LlmMessage {
	return makeToolResultMessage(id, undefined, text, isError);
}

/** The prompt text of an engine request, which is one user message carrying a text block. */
export function promptOf(body: Context): string {
	return (body.messages[0] as { content: Array<{ text: string }> }).content.map((block) => block.text).join("");
}

/** Options of a block-engine run in tests: the smallest budgets, and a model that answers as the case says. */
export function makeBlockEngineOptions(
	complete: EngineOptions["complete"],
	over: Partial<EngineOptions> = {},
): EngineOptions {
	return {
		summaryModel: { provider: "openai", id: "gpt-5", contextWindow: 200_000 } as Model<Api>,
		mapModel: { provider: "openai", id: "gpt-5", contextWindow: 200_000 } as Model<Api>,
		maxMaps: 4, budgetTokens: 6_000, batchMaxTokens: 200, singlePassMaxTokens: 200, navigationEnabled: false,
		pinned: new Set(), anchors: [], focus: null, userNote: null,
		allowRung2: async () => true,
		complete,
		...over,
	};
}

/** A compaction entry as the host records it; `overrides` replace the neutral defaults. */
export function makeCompactionEntry(id: string, overrides: Partial<CompactionEntry> = {}): CompactionEntry {
	return {
		type: "compaction",
		id,
		parentId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		summary: "",
		firstKeptEntryId: "",
		tokensBefore: 0,
		...overrides,
	};
}

// Run context for the extract -> synthesize stages, with the fields they read and the earlier stages' flags set.
// The defaults match the pipeline-integration fixture; the synthesis-call-coverage fixture passes its own model,
// session prefix and no reader estimator.
export function makeTieredRc(
	messages: LlmMessage[],
	{
		summaryModel,
		sessionPrefix = "test-session-",
		readerEstimator = true,
	}: { summaryModel?: Model<Api>; sessionPrefix?: string; readerEstimator?: boolean } = {},
): TieredRc {
	const notify = (..._args: unknown[]) => {};
	const services = createServices();
	// Without an explicit model, summary and segment models are separate objects, as in the pipeline-integration fixture.
	const defaultModel = () => ({ provider: "openai", id: "gpt-5", contextWindow: 200000 }) as Model<Api>;
	const summary = summaryModel ?? defaultModel();
	const segment = summaryModel ?? defaultModel();
	return {
		ctx: { cwd: "/tmp", getContextUsage: () => ({ tokens: 0 }), ui: { notify: () => {}, custom: async () => null } },
		services,
		notify,
		vlog: notify,
		flags: { autoTriggered: false, skipCompact: false, verbose: false, dryRun: false, force: false },
		cancellation: { controller: new AbortController(), signal: new AbortController().signal, timedOut: false, timeoutId: null },
		pendingRef: { value: null, createdAt: 0 },
		isRunning: { value: false },
		userNote: undefined,
		timeoutMs: 0,
		phaseTimings: [],
		pipelineStart: Date.now(),
		phaseStart: Date.now(),
		sessionId: sessionPrefix + Math.random().toString(36).slice(2),
		branch: messages,
		msgs: messages.map((message, index) => ({ id: "m-" + index, type: "message", message })),
		totalTokens: 1000,
		contextPercent: 30,
		toolPercent: 20,
		keepFrom: 0,
		toCompact: messages.map((m, i) => ({ id: "m-" + i, type: "message", message: m })),
		firstKeptId: "m-0",
		compactTokens: 500,
		accTokens: 500,
		llmMessages: messages,
		llmEntryIds: messages.map((_, index) => "m-" + index),
		tier: "balanced",
		summaryModel: summary,
		segModel: segment,
		modelLabel: summary.provider + "/" + summary.id,
		profile: "balanced",
		summaryAuth: { apiKey: "test-key" },
		segAuth: { apiKey: "test-key" },
		config: {
			profile: "balanced", autoTrigger: { enabled: false, threshold: 0.8 },
			backupEnabled: false, backupDir: "/tmp/test-backups",
			models: { summary: undefined, segment: undefined },
		},
		profileCfg: {
			singlePassMaxTokens: 50000, batchMaxTokens: 8000,
			summaryBudgetTokens: 2000, keepRecentTokens: 10000,
			minChunkTokens: 500, maxChunkTokens: 4000,
		},
		estimator: makeTokenEstimator(summary.provider, summary.id, services.tokenCalibration),
		...(readerEstimator
			? { readerEstimator: makeReaderTokenEstimator({ provider: summary.provider, id: summary.id, api: "openai-responses" }, services.tokenCalibration) }
			: {}),
		providerCaps: {
			maxOutputTokens: 8192, supportsTools: true as boolean | "probe",
			tokenRatioEstimate: 4.0, concurrencyLimit: 5,
			cacheStrategy: "none", timeoutMultiplier: 1.0,
			singlePassTokenMultiplier: 1.0,
		},
		stage: "tiered",
	} as unknown as TieredRc;
}

// Points HOME at a fresh temp dir with ~/.pi/agent for each test; returns a getter for it.
export function useTempHome(prefix: string): () => string {
	const originalHome = process.env.HOME;
	let home = "";
	beforeEach(() => {
		home = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
		process.env.HOME = home;
		fs.mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
		resetConfigCache();
	});
	afterEach(() => {
		fs.rmSync(home, { recursive: true, force: true });
		if (originalHome === undefined) delete process.env.HOME;
		else process.env.HOME = originalHome;
		resetConfigCache();
	});
	return () => home;
}

export type FakeScreen = { render(width: number): string[]; handleInput?(data: string): void; capturesViewportInput?: boolean };

// A ctx.ui.custom that builds the component at once and keeps it; done() resolves the returned promise.
export function fakeCustom<T = FakeScreen>(rows = 24, columns = 80, onDone?: () => void) {
	const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
	let component: T | undefined;
	return {
		get component() { return component; },
		custom: (factory: (...args: unknown[]) => T) => new Promise<void>((resolve) => {
			component = factory({ requestRender: () => {}, terminal: { rows, columns } }, theme, getKeybindings(), () => { onDone?.(); resolve(); });
		}),
	};
}
