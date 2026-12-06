import { beforeEach, describe, expect, it } from "bun:test";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { BudgetGuard, createServices } from "../src/infra/services.ts";
import { PROFILES, REASONING_OUTPUT_HEADROOM_TOKENS } from "../packages/shared/src/constants.ts";
import { clearSynthesisCache } from "../src/infra/synthesis-cache.ts";
import {
	BatchSummaryFormatError,
	summarizeBatch,
	assembleFallback,
	assembleLLM,
	buildSinglePassRequest,
	buildBatchRequest,
	singlePassCompact,
	chunkLlmMessages,
} from "../src/phases/synthesize.ts";
import type {
	LlmChunk,
	LlmMessage,
	StructuredExtraction,
} from "../packages/shared/src/types.ts";

const model = {
	provider: "test-provider",
	id: "test-model",
	api: "openai-responses",
	contextWindow: 100_000,
} as Model<Api>;

const extraction: StructuredExtraction = {
	modifiedFiles: [],
	readFiles: [],
	deletedFiles: [],
	errors: [],
	decisions: [],
	constraints: [],
	topics: [],
	timeline: [],
	mainGoal: "Preserve the decision",
	lastUserMessages: ["Keep atomic writes"],
	lastErrors: [],
	messageCount: 1,
};

const chunk: LlmChunk = {
	topic: "Persistence",
	startIndex: 0,
	endIndex: 0,
	tokenEstimate: 20,
	priority: "high",
	messages: [
		{
			role: "user",
			content: [{ type: "text", text: "Keep atomic writes" }],
			timestamp: 1,
		} as LlmMessage,
	],
};

function response(text: string, stopReason = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: text ? [{ type: "text", text }] : [],
		usage: { input: 1, output: 1 },
		stopReason,
		timestamp: Date.now(),
	} as AssistantMessage;
}

const valid = [
	"### CHUNK 1: Persistence",
	"**Summary**: Atomic writes remain required.",
	"**Decisions**: Keep atomic writes",
	"**Modified**: None",
	"**Read**: None",
	"**Deleted**: None",
	"**Priority**: high",
].join("\n");

function withoutField(field: string): string {
	return valid
		.split("\n")
		.filter((line) => !line.startsWith("**" + field + "**:"))
		.join("\n");
}

async function expectBatchFormatError(
	promise: Promise<unknown>,
): Promise<void> {
	try {
		await promise;
		throw new Error("Expected batch response validation to fail");
	} catch (error) {
		expect(error).toBeInstanceOf(BatchSummaryFormatError);
	}
}

beforeEach(() => clearSynthesisCache());

describe("summarizeBatch response validation", () => {
	it("does not cache an empty successful response", async () => {
		let calls = 0;
		const services = createServices({
			llm: {
				complete: async () => response(calls++ === 0 ? "" : valid),
			},
		});

		await expectBatchFormatError(summarizeBatch(
				[chunk],
				extraction,
				model,
				{ apiKey: "test" },
				undefined,
				services,
				1_000,
				"session",
			));

		const retried = await summarizeBatch(
			[chunk],
			extraction,
			model,
			{ apiKey: "test" },
			undefined,
			services,
			1_000,
			"session",
		);
		expect(retried[0].summary).toBe("Atomic writes remain required.");
		expect(calls).toBe(2);

		await summarizeBatch(
			[chunk],
			extraction,
			model,
			{ apiKey: "test" },
			undefined,
			services,
			1_000,
			"session",
		);
		expect(calls).toBe(2);
	});

	it("rejects and does not cache sections missing required fields", async () => {
		for (const field of [
			"Priority",
			"Summary",
			"Decisions",
			"Modified",
			"Deleted",
			"Read",
		]) {
			clearSynthesisCache();
			let calls = 0;
			const services = createServices({
				llm: {
					complete: async () => response(calls++ === 0 ? withoutField(field) : valid),
				},
			});

			await expectBatchFormatError(summarizeBatch(
				[chunk],
				extraction,
				model,
				{ apiKey: "test" },
				undefined,
				services,
				1_000,
				"session",
			));
			await summarizeBatch(
				[chunk],
				extraction,
				model,
				{ apiKey: "test" },
				undefined,
				services,
				1_000,
				"session",
			);
			expect(calls).toBe(2);
		}
	});

	it("does not reuse a cached batch across endpoints", async () => {
		let calls = 0;
		const services = createServices({ llm: { complete: async () => (calls++, response(valid)) } });
		for (const baseUrl of ["https://a.example", "https://b.example"]) {
			await summarizeBatch([chunk], extraction, { ...model, baseUrl } as Model<Api>, { apiKey: "test" }, undefined, services, undefined, "scope");
		}
		expect(calls).toBe(2);
	});

	it("accepts explicit None values for optional list fields", async () => {
		const services = createServices({
			llm: {
				complete: async () => response(
					valid.replace("**Decisions**: Keep atomic writes", "**Decisions**: None"),
				),
			},
		});
		const result = await summarizeBatch(
			[chunk],
			extraction,
			model,
			{ apiKey: "test" },
			undefined,
			services,
		);
		expect(result[0].keyDecisions).toEqual([]);
		expect(result[0].filesModified).toEqual([]);
		expect(result[0].filesDeleted).toEqual([]);
		expect(result[0].filesRead).toEqual([]);
	});

	it("rejects truncated, partial, and duplicate chunk responses", async () => {
		const second = { ...chunk, topic: "Follow-up", startIndex: 1, endIndex: 1 };
		for (const malformed of [
			response(valid, "length"),
			response(valid),
			response(valid + "\n\n" + valid),
		]) {
			const services = createServices({
				llm: { complete: async () => malformed },
			});
			await expectBatchFormatError(summarizeBatch(
					malformed.stopReason === "length" ? [chunk] : [chunk, second],
					extraction,
					model,
					{ apiKey: "test" },
					undefined,
					services,
				));
		}
	});

	it("self-heals a length-truncated batch with one minimal-reasoning retry (#62)", async () => {
		const calls: Array<Record<string, unknown>> = [];
		const services = createServices({
			thinkingLevels: {
				summaryThinkingLevel: "high",
				segmentationThinkingLevel: null,
			},
			llm: {
				complete: async (_m: unknown, _b: unknown, opts: Record<string, unknown>) => {
				calls.push(opts);
				return response(valid, calls.length === 1 ? "length" : "stop");
			},
			},
		});

		const result = await summarizeBatch(
			[chunk],
			extraction,
			model,
			{ apiKey: "test" },
			undefined,
			services,
			1_000,
			"session",
		);

		expect(result[0].summary).toBe("Atomic writes remain required.");
		expect(calls.length).toBe(2);
		expect(calls[0].reasoning).toBe("high"); // configured level on first attempt
		expect(calls[1].reasoning).toBe("minimal"); // retry caps thinking
	});

	it("retries a truncated reasoning batch once at its thinking-headroom cap with minimal reasoning", async () => {
		const calls: Array<Record<string, unknown>> = [];
		const services = createServices({
			thinkingLevels: { summaryThinkingLevel: "high", segmentationThinkingLevel: null },
			llm: {
				complete: async (_m: unknown, _b: unknown, opts: Record<string, unknown>) => {
					calls.push(opts);
					return response(valid, calls.length === 1 ? "length" : "stop");
				},
			},
		});
		const thinking = { ...model, reasoning: true, maxTokens: 64_000 } as Model<Api>;
		const result = await summarizeBatch([chunk], extraction, thinking, { apiKey: "test" }, undefined, services, 1_000, "session");
		expect(result[0].summary).toBe("Atomic writes remain required.");
		expect(calls.map(call => [call.reasoning, call.maxTokens])).toEqual([
			["high", 1_000 + REASONING_OUTPUT_HEADROOM_TOKENS],
			["minimal", 1_000 + REASONING_OUTPUT_HEADROOM_TOKENS], // same cap, not doubled
		]);
	});

	it("still throws (deterministic fallback upstream) when the retry also length-truncates", async () => {
		let calls = 0;
		const services = createServices({
			thinkingLevels: {
				summaryThinkingLevel: "high",
				segmentationThinkingLevel: null,
			},
			llm: {
				complete: async () => {
					calls++;
					return response(valid, "length");
				},
			},
		});

		await expectBatchFormatError(
			summarizeBatch([chunk], extraction, model, { apiKey: "test" }, undefined, services),
		);
		expect(calls).toBe(2); // one attempt + one retry
	});

	it("skips a minimal-reasoning retry when the model has no output headroom", async () => {
		let calls = 0;
		const services = createServices({
			llm: {
				complete: async () => {
					calls++;
					return response(valid, "length");
				},
			},
		});

		await expectBatchFormatError(
			summarizeBatch([chunk], extraction, { ...model, maxTokens: 1_000 }, { apiKey: "test" }, undefined, services, 1_000),
		);
		expect(calls).toBe(1);
	});

	it("recovers a minimal-reasoning length stop with bounded output headroom", async () => {
		const limits: number[] = [];
		const services = createServices({
			budget: new BudgetGuard(3, 0, undefined, 100_000, 20_000),
			llm: { complete: async (_model, _body, options) => {
				limits.push(options.maxTokens!);
				return response(valid, options.maxTokens! < 1_500 ? "length" : "stop");
			} },
		});
		const result = await summarizeBatch([chunk], extraction, model, { apiKey: "test" }, undefined, services, 1_000);
		expect(result[0].summary).toBe("Atomic writes remain required.");
		expect(limits).toEqual([1_000, 2_000]);
		expect(services.budget.remainingCalls()).toBe(1); // Still reserved for assembly.
	});

	it("never spends the final assembly call on a larger-output retry", async () => {
		const services = createServices({
			budget: new BudgetGuard(2),
			llm: { complete: async () => response(valid, "length") },
		});
		await expectBatchFormatError(summarizeBatch([chunk], extraction, model, { apiKey: "test" }, undefined, services, 1_000));
		expect(services.budget.callCount()).toBe(1);
	});

	it("caps a larger-output retry to the model and remaining run allowance", async () => {
		const limits: number[] = [];
		const services = createServices({
			budget: new BudgetGuard(3, 0, undefined, 100_000, 2_500),
			llm: { complete: async (_model, _body, options) => {
				limits.push(options.maxTokens!);
				return { ...response(valid, limits.length === 1 ? "length" : "stop"), usage: { input: 1, output: options.maxTokens! } } as AssistantMessage;
			} },
		});
		await summarizeBatch([chunk], extraction, { ...model, maxTokens: 1_600 }, { apiKey: "test" }, undefined, services, 1_000);
		expect(limits).toEqual([1_000, 1_500]);
	});

	it("does not retry non-length format failures", async () => {
		let calls = 0;
		const second = { ...chunk, topic: "Follow-up", startIndex: 1, endIndex: 1 };
		const services = createServices({
			llm: {
				complete: async () => {
				calls++;
				return response(valid + "\n\n" + valid); // duplicate chunk ids
				},
			},
		});

		await expectBatchFormatError(
			summarizeBatch([chunk, second], extraction, model, { apiKey: "test" }, undefined, services),
		);
		expect(calls).toBe(1);
	});
});

describe("focus boost", () => {
	const messages = [{ role: "user", content: [{ type: "text", text: "Keep Atomic writes" }] } as LlmMessage];
	const priorityFor = (focus?: string) => chunkLlmMessages(messages, [], PROFILES.balanced, undefined, focus)[0]!.priority;

	it("raises a matching normal chunk to high, case-insensitively", () => {
		expect(priorityFor("atomic WRITES")).toBe("high");
	});

	it("leaves the priority alone without a match or without a focus", () => {
		expect(priorityFor("unrelated")).toBe("normal");
		expect(priorityFor()).toBe("normal");
	});
});

describe("two-part prompt", () => {
	it("sends the stable prefix first and the run-specific suffix second", () => {
		const request = buildSinglePassRequest("the conversation", extraction, null, "", model, 1_000, "latency");
		const texts = request.context.messages.map((m) => (m as { content: Array<{ text: string }> }).content[0]!.text);
		expect(texts).toHaveLength(2);
		expect(texts[0]).toContain("Target summary length: 1000 tokens.");
		expect(texts[0]).not.toContain("the conversation");
		expect(texts[1]).toStartWith("## User Focus\nPreserve extra detail about: latency\n\n");
		expect(texts[1]).toContain("the conversation");
	});
});

describe("summarizeBatch per-chunk summary fallbacks are unreachable", () => {
	const second = { ...chunk, topic: "Follow-up", startIndex: 1, endIndex: 1 };
	const run = (batch: LlmChunk[], text: string) =>
		summarizeBatch(
			batch,
			extraction,
			model,
			{ apiKey: "test" },
			undefined,
			createServices({ llm: { complete: async () => response(text) } }),
		);
	const rejects = async (p: Promise<unknown>, message: RegExp) => {
		let err: unknown;
		try {
			await p;
		} catch (e) {
			err = e;
		}
		expect(err).toBeInstanceOf(BatchSummaryFormatError);
		expect((err as Error).message).toMatch(message);
	};

	it("rejects a whitespace-only Summary instead of falling back to the section body", async () => {
		const text = withoutField("Summary") + "\n**Summary**:   ";
		await rejects(run([chunk], text), /missing usable Summary for chunk\(s\): 1/);
	});

	it("rejects a None Summary in any case", async () => {
		for (const none of ["None", "none", "NONE"]) {
			await rejects(
				run([chunk], valid.replace("Atomic writes remain required.", none)),
				/missing usable Summary for chunk\(s\): 1/,
			);
		}
	});

	it("rejects a section with a header but no body instead of using chunk text", async () => {
		await rejects(run([chunk], "### CHUNK 1: Persistence\n"), /chunk 1 missing field\(s\): Priority, Summary/);
	});

	it("rejects empty and prose-only output instead of using chunk text", async () => {
		await rejects(run([chunk], ""), /missing chunk section\(s\): 1/);
		await rejects(run([chunk], "Sorry, I cannot summarize this."), /missing chunk section\(s\): 1/);
	});

	it("rejects a skipped chunk section in a multi-chunk batch", async () => {
		await rejects(run([chunk, second], valid), /missing chunk section\(s\): 2/);
	});

	it("rejects an empty or malformed retry after a length stop", async () => {
		for (const retryText of ["", withoutField("Summary")]) {
			let calls = 0;
			const services = createServices({
				llm: { complete: async () => (calls++ === 0 ? response(valid, "length") : response(retryText)) },
			});
			await rejects(
				summarizeBatch([chunk], extraction, model, { apiKey: "test" }, undefined, services, 1_000),
				/missing chunk section|missing field/,
			);
			expect(calls).toBe(2);
		}
	});

	it("returns the model Summary line for the smallest accepted response", async () => {
		const result = await run([chunk], valid);
		expect(result[0].summary).toBe("Atomic writes remain required.");
	});

	it("rejects a blank Summary followed by another field instead of taking that field line", async () => {
		const text = valid.replace("Atomic writes remain required.", "");
		await rejects(run([chunk], text), /missing usable Summary for chunk\(s\): 1/);
	});

	it("still parses a same-line Summary with extra spacing around the value", async () => {
		const result = await run([chunk], valid.replace("**Summary**: ", "**Summary**:\t  ").replace("required.", "required.  "));
		expect(result[0].summary).toBe("Atomic writes remain required.");
	});
});

describe("prompt placeholders", () => {
	const dollars = "echo $$ then $& and $` and $' end";
	const singlePass = (convText: string): string => {
		const request = buildSinglePassRequest(convText, extraction, null, "", model, 1_000);
		const messages = request.context.messages as Array<{ content: Array<{ text: string }> }>;
		return messages.map((message) => message.content.map((block) => block.text).join("")).join("\n");
	};

	it("keeps double-dollar literal in the filled conversation", () => {
		expect(singlePass("price $$ total")).toContain("price $$ total");
	});

	it("keeps dollar-ampersand literal in the filled conversation", () => {
		expect(singlePass("total $& done")).toContain("total $& done");
	});

	it("keeps apostrophe-dollar literal in the filled conversation", () => {
		expect(singlePass("apostrophe $' tail")).toContain("apostrophe $' tail");
	});

	it("keeps backtick-dollar literal in the filled conversation", () => {
		const text = "before " + String.fromCharCode(36, 96) + " after";
		expect(singlePass(text)).toContain(text);
	});

	it("does not re-substitute placeholders found inside inserted values", () => {
		const request = buildSinglePassRequest("the conversation", extraction, null, "see {CONVERSATION} here", model, 1_000);
		const messages = request.context.messages as Array<{ content: Array<{ text: string }> }>;
		const prompt = messages.map((message) => message.content.map((block) => block.text).join("")).join("\n");
		expect(prompt).toContain("see {CONVERSATION} here");
		expect(prompt.split("the conversation").length - 1).toBe(1);
	});

	it("inserts chunk text literally in the batch prompt", () => {
		const text = "echo $$ then $& and $` end";
		const literal: LlmChunk = {
			...chunk,
			messages: [{ role: "user", content: [{ type: "text", text }], timestamp: 1 } as LlmMessage],
		};
		const request = buildBatchRequest([literal], extraction, model, 1_000);
		expect(request.dynamicSuffix).toContain(text);
	});

	it("inserts previous context literally in the assembly prompt", async () => {
		let prompt = "";
		const services = createServices({
			llm: { complete: async (_m, body) => {
				prompt = JSON.stringify(body);
				return response(assembleFallback([], extraction));
			} },
		});
		await assembleLLM([], extraction, null, model, { apiKey: "test" }, 3_000, dollars, undefined, services);
		expect(prompt).toContain(JSON.stringify(dollars).slice(1, -1));
		expect(prompt).not.toContain("{SUMMARIES}");
	});
});

describe("synthesis output budgets", () => {
	it("tells a batch its output budget and required coverage", () => {
		const request = buildBatchRequest([chunk], extraction, model, 1_000);
		const prompt = JSON.stringify(request.context);
		expect(prompt).toContain("1000 output tokens");
		expect(prompt).toContain("all 1 chunk sections");
		expect(request.maxTokens).toBe(1_000);
	});

	it("separates the final summary target from the hard completion ceiling", async () => {
		const text = assembleFallback([], extraction);
		const limits: number[] = [];
		const services = createServices({
			llm: { complete: async (_model, body, options) => {
				limits.push(options.maxTokens!);
				expect(JSON.stringify(body)).toContain("Target summary length: 3000 tokens");
				return response(text, options.maxTokens! <= 3_000 ? "length" : "stop");
			} },
		});
		const request = buildSinglePassRequest("Conversation", extraction, null, "", model, 3_000);
		expect((await singlePassCompact(request, model, { apiKey: "test" }, undefined, services)).summary).toBe(text);
		expect(await assembleLLM([], extraction, null, model, { apiKey: "test" }, 3_000, "", undefined, services)).toBe(text);
		expect(limits).toEqual([6_000, 6_000]);
	});

	it("still obeys model output limits and the run's output budget", async () => {
		const limits: number[] = [];
		const services = createServices({
			budget: new BudgetGuard(3, 0, undefined, 100_000, 1_024),
			llm: { complete: async (_model, _body, options) => {
				limits.push(options.maxTokens!);
				return { ...response(assembleFallback([], extraction)), usage: { input: 1, output: 1_024 } } as AssistantMessage;
			} },
		});
		const cappedModel = { ...model, maxTokens: 1_024 };
		await assembleLLM([], extraction, null, cappedModel, { apiKey: "test" }, 3_000, "", undefined, services);
		expect(limits).toEqual([1_024]);
		await expect(assembleLLM([], extraction, null, cappedModel, { apiKey: "test" }, 3_000, "", undefined, services)).rejects.toThrow(/budget exhausted/);
		expect(limits).toHaveLength(1);
	});

	it("adds thinking headroom for reasoning models but keeps the visible targets", async () => {
		const limits: number[] = [];
		const services = createServices({
			llm: { complete: async (_model, _body, options) => {
				limits.push(options.maxTokens!);
				return response(assembleFallback([], extraction));
			} },
		});
		const plain = { ...model, reasoning: false, maxTokens: 64_000 };
		const thinking = { ...plain, reasoning: true };
		const batch = buildBatchRequest([chunk], extraction, thinking, 1_000);
		expect(JSON.stringify(batch.context)).toContain("Target at most 1000 output tokens");
		expect(batch.maxTokens).toBe(1_000 + REASONING_OUTPUT_HEADROOM_TOKENS);
		expect(buildBatchRequest([chunk], extraction, plain, 1_000).maxTokens).toBe(1_000);
		const single = buildSinglePassRequest("Conversation", extraction, null, "", thinking, 6_000);
		expect(JSON.stringify(single.context)).toContain("Target summary length: 6000 tokens");
		expect(single.maxTokens).toBe(12_000 + REASONING_OUTPUT_HEADROOM_TOKENS);
		// Above the 8,192 provider-table default: the model's own limit is the ceiling.
		expect(buildSinglePassRequest("Conversation", extraction, null, "", plain, 6_000).maxTokens).toBe(12_000);
		await assembleLLM([], extraction, null, thinking, { apiKey: "test" }, 6_000, "", undefined, services);
		await assembleLLM([], extraction, null, plain, { apiKey: "test" }, 6_000, "", undefined, services);
		expect(limits).toEqual([12_000 + REASONING_OUTPUT_HEADROOM_TOKENS, 12_000]);
	});

	it("caps thinking headroom at the model limit, else at the provider table", async () => {
		const limits: number[] = [];
		const services = createServices({
			llm: { complete: async (_model, _body, options) => {
				limits.push(options.maxTokens!);
				return response(assembleFallback([], extraction));
			} },
		});
		const capped = { ...model, reasoning: true, maxTokens: 12_000 };
		expect(buildBatchRequest([chunk], extraction, capped, 1_000).maxTokens).toBe(12_000);
		expect(buildSinglePassRequest("Conversation", extraction, null, "", capped, 3_000).maxTokens).toBe(12_000);
		await assembleLLM([], extraction, null, capped, { apiKey: "test" }, 3_000, "", undefined, services);
		expect(limits).toEqual([12_000]);
		// Unknown model limit: the 8,192 default provider table applies.
		expect(buildBatchRequest([chunk], extraction, { ...model, reasoning: true }, 1_000).maxTokens).toBe(8_192);
	});
});

describe("final output completion contract (A09)", () => {
	const truncatedText =
		assembleFallback([], extraction) + "\n\n```ts\nconst unfinished =";
	const validText = assembleFallback([], extraction);

	it("rejects a length-truncated single-pass summary instead of returning it", async () => {
		const services = createServices({
			llm: { complete: async () => response(truncatedText, "length") },
		});
		const request = buildSinglePassRequest("Conversation", extraction, null, "", model, 6_000);
		await expect(
			singlePassCompact(request, model, { apiKey: "test" }, undefined, services),
		).rejects.toThrow(/truncat/i);
	});

	it("rejects a length-truncated assembly summary instead of returning it", async () => {
		const services = createServices({
			llm: { complete: async () => response(truncatedText, "length") },
		});
		await expect(
			assembleLLM([], extraction, null, model, { apiKey: "test" }, 512, "", undefined, services),
		).rejects.toThrow(/truncat/i);
	});

	it("rejects an unclosed Markdown fence even with a terminal stop reason", async () => {
		const services = createServices({
			llm: { complete: async () => response(truncatedText, "stop") },
		});
		const request = buildSinglePassRequest("Conversation", extraction, null, "", model, 6_000);
		await expect(
			singlePassCompact(request, model, { apiKey: "test" }, undefined, services),
		).rejects.toThrow(/truncat/i);
		await expect(
			assembleLLM([], extraction, null, model, { apiKey: "test" }, 512, "", undefined, services),
		).rejects.toThrow(/truncat/i);
	});

	it("rejects every nonterminal stop reason in both final paths (A09)", async () => {
		for (const stopReason of ["length", "toolUse", "error", "aborted", "pending", "deferred"]) {
			const services = createServices({
				llm: { complete: async () => response(validText, stopReason) },
			});
			const request = buildSinglePassRequest("Conversation", extraction, null, "", model, 6_000);
			await expect(
				singlePassCompact(request, model, { apiKey: "test" }, undefined, services),
			).rejects.toThrow(/truncat/i);
			await expect(
				assembleLLM([], extraction, null, model, { apiKey: "test" }, 512, "", undefined, services),
			).rejects.toThrow(/truncat/i);
		}
	});

	it("retains valid terminal single-pass and assembly outputs", async () => {
		for (const stopReason of ["stop", "endTurn"]) {
			const services = createServices({
				llm: { complete: async () => response(validText, stopReason) },
			});
			const request = buildSinglePassRequest("Conversation", extraction, null, "", model, 6_000);
			const single = await singlePassCompact(request, model, { apiKey: "test" }, undefined, services);
			expect(single.summary).toBe(validText);
			expect(
				await assembleLLM([], extraction, null, model, { apiKey: "test" }, 512, "", undefined, services),
			).toBe(validText);
		}
	});
});
