import { createServices } from "../src/infra/services.ts";
import { makeReaderTokenEstimator, makeTokenEstimator } from "../../shared/src/utils/tokens.ts";
import type { CompactionState, StructuredExtraction } from "../../shared/src/types.ts";

export function makeExtraction(partial: Partial<StructuredExtraction> = {}): StructuredExtraction {
	return {
		modifiedFiles: [],
		readFiles: [],
		deletedFiles: [],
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
			? { _prepared: true, _windowed: true, _recovered: true, _tiered: true, _extracted: true, _synthesized: true, _verified: true }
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
