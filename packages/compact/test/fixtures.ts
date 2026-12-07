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
