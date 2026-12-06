import { describe, it, expect } from "bun:test";
import { parseExplorationReport, fallbackExplorationReport, shouldExplore, buildExplorationReportFromParsed, executeExplorationTool, exploreConversation } from "../src/phases/explore.ts";
import { createServices } from "../src/infra/services.ts";
import { MAX_EXPLORATION_ROUNDS, REASONING_OUTPUT_HEADROOM_TOKENS } from "../packages/shared/src/constants.ts";
import type { LlmMessage } from "../packages/shared/src/types.ts";

describe("parseExplorationReport", () => {
  it("parses raw JSON", () => {
    const json = '{"boundaries":[{"afterIndex":5,"topic":"Auth","priority":"high","confidence":0.9}],"mainGoal":"Build auth","sessionType":"implementation","enrichedConstraints":[],"crossReferences":[],"statusAssessment":{"done":[],"inProgress":[],"blocked":[]},"criticalContext":[],"keyDecisions":[]}';
    const report = parseExplorationReport(json, []);
    expect(report.boundaries.length).toBe(1);
    expect(report.boundaries[0].topic).toBe("Auth");
    expect(report.mainGoal).toBe("Build auth");
  });

  it("parses markdown-fenced JSON", () => {
    const json = '```json\n{"boundaries":[],"mainGoal":"x","sessionType":"review"}\n```';
    const report = parseExplorationReport(json, []);
    expect(report.mainGoal).toBe("x");
    expect(report.sessionType).toBe("review");
  });

  it("returns fallback for invalid JSON", () => {
    const report = parseExplorationReport("not json at all", []);
    expect(report.boundaries.length).toBe(0);
    expect(report.mainGoal).toBe("");
  });

  it("extracts boundaries array from malformed JSON", () => {
    const text = 'some text before {"boundaries": [{"afterIndex":3,"topic":"X","priority":"normal","confidence":0.5}]} and after';
    const report = parseExplorationReport(text, []);
    expect(report.boundaries.length).toBe(1);
    expect(report.boundaries[0].topic).toBe("X");
  });
});

describe("buildExplorationReportFromParsed", () => {
  it("returns a fallback for primitive JSON values (number/string/boolean)", () => {
    // A model can return JSON that parses to a non-object (e.g. just `42`).
    // The builder must not throw on such input — it falls back to an empty
    // report so the pipeline can continue with heuristic boundaries.
    expect(() => buildExplorationReportFromParsed(42, [])).not.toThrow();
    expect(() => buildExplorationReportFromParsed("a string", [])).not.toThrow();
    expect(() => buildExplorationReportFromParsed(true, [])).not.toThrow();
    const report = buildExplorationReportFromParsed(42, []);
    expect(report.boundaries.length).toBe(0);
  });

  it("returns a fallback for null", () => {
    expect(() => buildExplorationReportFromParsed(null, [])).not.toThrow();
    const report = buildExplorationReportFromParsed(null, []);
    expect(report.boundaries.length).toBe(0);
  });

  it("parses a well-formed object", () => {
    const report = buildExplorationReportFromParsed(
      { boundaries: [{ afterIndex: 2, topic: "X", priority: "normal", confidence: 0.5 }], mainGoal: "g", sessionType: "review" },
      [],
    );
    expect(report.boundaries.length).toBe(1);
    expect(report.mainGoal).toBe("g");
    expect(report.sessionType).toBe("review");
  });
});

describe("buildExplorationReportFromParsed — boundary normalization", () => {
  const fourMsgs: LlmMessage[] = [1, 2, 3, 4].map(() => ({ role: "user", content: "x" }));

  it("clamps a negative afterIndex up to 0", () => {
    const report = buildExplorationReportFromParsed(
      { boundaries: [{ afterIndex: -5, topic: "X", priority: "normal", confidence: 0.5 }] }, [],
    );
    expect(report.boundaries[0].afterIndex).toBe(0);
  });

  it("clamps afterIndex down to llmLength - 2", () => {
    const report = buildExplorationReportFromParsed(
      { boundaries: [{ afterIndex: 100, topic: "X", priority: "normal", confidence: 0.5 }] }, fourMsgs,
    );
    // fourMsgs.length = 4 → maxIndex = max(0, 4 - 2) = 2
    expect(report.boundaries[0].afterIndex).toBe(2);
  });

  it("falls back to 0.5 confidence when confidence is non-numeric", () => {
    const report = buildExplorationReportFromParsed(
      { boundaries: [{ afterIndex: 1, topic: "X", priority: "normal", confidence: "high" }] }, [],
    );
    expect(report.boundaries[0].confidence).toBe(0.5);
  });

  it("clamps a numeric confidence into [0, 1]", () => {
    const over = buildExplorationReportFromParsed(
      { boundaries: [{ afterIndex: 1, topic: "X", priority: "normal", confidence: 5 }] }, [],
    );
    expect(over.boundaries[0].confidence).toBe(1);
    const under = buildExplorationReportFromParsed(
      { boundaries: [{ afterIndex: 1, topic: "X", priority: "normal", confidence: -3 }] }, [],
    );
    expect(under.boundaries[0].confidence).toBe(0);
  });

  it("defaults an invalid priority to normal", () => {
    const report = buildExplorationReportFromParsed(
      { boundaries: [{ afterIndex: 1, topic: "X", priority: "urgent", confidence: 0.5 }] }, [],
    );
    expect(report.boundaries[0].priority).toBe("normal");
  });

  it("returns empty mainGoal for a non-string value", () => {
    const report = buildExplorationReportFromParsed({ mainGoal: 42 }, []);
    expect(report.mainGoal).toBe("");
  });
  it("canonicalizes fractional indexes, sorts, and deduplicates clamped boundaries", () => {
    const report = buildExplorationReportFromParsed({
      boundaries: [
        { afterIndex: 2.9, topic: "later", priority: "normal", confidence: 1 },
        { afterIndex: 1.8, topic: "first", priority: "normal", confidence: 1 },
        { afterIndex: 2.1, topic: "duplicate", priority: "normal", confidence: 1 },
      ],
    }, [1, 2, 3, 4, 5].map(() => ({ role: "user", content: "x" })));
    expect(report.boundaries.map(boundary => boundary.afterIndex)).toEqual([1, 2]);
  });

  it("bounds tool indexes and rejects empty broad-match arguments", () => {
    const messages: LlmMessage[] = [
      { role: "user", content: "alpha" },
      { role: "toolResult", toolCallId: "1", content: "beta" },
    ];
    expect(JSON.parse(executeExplorationTool({ name: "get_message_range", arguments: { start: -10, end: 99.8 } }, messages))).toHaveLength(2);
    expect(executeExplorationTool({ name: "search_conversation", arguments: { query: "" } }, messages)).toContain("non-empty");
    expect(executeExplorationTool({ name: "get_file_changes", arguments: { path: "" } }, messages)).toContain("non-empty");
  });
});

describe("fallbackExplorationReport", () => {
  it("extracts main goal from messages", () => {
    const msgs: LlmMessage[] = [
      { role: "user", content: "Build a CLI tool" },
    ];
    const report = fallbackExplorationReport(msgs);
    expect(report.mainGoal).toBe("Build a CLI tool");
    expect(report.boundaries.length).toBe(0);
  });
});

describe("exploration cost guard", () => {
  it("caps the growing tool loop and every exploration response", async () => {
    const requests: Array<{ tools: boolean; maxTokens?: number }> = [];
    let call = 0;
    const services = createServices({
      llm: {
        complete: async (model, body, opts) => {
          call++;
          const hasTools = Array.isArray((body as any).tools);
          requests.push({ tools: hasTools, maxTokens: opts.maxTokens });
          const content = hasTools
            ? [{ type: "toolCall", id: "call-" + call, name: "get_context_around", arguments: { index: 1, radius: 1 } }]
            : [{ type: "text", text: '{"boundaries":[{"afterIndex":1,"topic":"done","priority":"normal","confidence":0.8}],"mainGoal":"g","sessionType":"implementation"}' }];
          return {
            role: "assistant", content, api: model.api, provider: model.provider, model: model.id,
            usage: { input: 10, output: 5, cacheRead: 0 }, stopReason: hasTools ? "toolUse" : "stop", timestamp: Date.now(),
          } as any;
        },
      },
    });
    const messages = [
      { role: "user", content: "one" },
      { role: "assistant", content: "two" },
      { role: "user", content: "three" },
    ] as LlmMessage[];
    const extraction = {
      modifiedFiles: [], readFiles: [], deletedFiles: [], errors: [], decisions: [], constraints: [], topics: [], timeline: [],
      mainGoal: "g", lastUserMessages: [], lastErrors: [], messageCount: messages.length,
    } as any;
    const model = { id: "test", provider: "openai", api: "openai-responses", contextWindow: 128_000, maxTokens: 128_000 } as any;

    await exploreConversation(messages, extraction, model, { apiKey: "k" }, undefined, undefined, undefined, undefined, undefined, services);

    expect(requests.filter(request => request.tools)).toHaveLength(MAX_EXPLORATION_ROUNDS);
    expect(requests.filter(request => request.tools).every(request => request.maxTokens === 4096)).toBe(true);
  });

  it.each([false, true])("adds thinking headroom to every exploration request only for reasoning models (reasoning: %p)", async (reasoning) => {
    const limits: number[] = [];
    let toolRequests = 0;
    const services = createServices({
      llm: {
        complete: async (model, body, opts) => {
          limits.push(opts.maxTokens!);
          const hasTools = Array.isArray((body as any).tools);
          // The probe calls a tool, the loop round fails, and neither fallback returns a report.
          if (hasTools && toolRequests++) throw new Error("loop unavailable");
          const content = hasTools
            ? [{ type: "toolCall", id: "call-1", name: "get_context_around", arguments: { index: 0, radius: 1 } }]
            : [{ type: "text", text: "no report" }];
          return {
            role: "assistant", content, api: model.api, provider: model.provider, model: model.id,
            usage: { input: 10, output: 5, cacheRead: 0 }, stopReason: "stop", timestamp: Date.now(),
          } as any;
        },
      },
    });
    const messages = [{ role: "user", content: "inspect a complex session" }] as LlmMessage[];
    const extraction = {
      modifiedFiles: [], readFiles: [], deletedFiles: [], errors: [], decisions: [], constraints: [], topics: [], timeline: [],
      mainGoal: "g", lastUserMessages: [], lastErrors: [], messageCount: 1,
    } as any;
    const model = { id: "explorer", provider: "minimax", api: "anthropic-messages", contextWindow: 200_000, maxTokens: 131_072, reasoning } as any;

    await exploreConversation(messages, extraction, model, { apiKey: "k" }, undefined, undefined, undefined, undefined, undefined, services);

    expect(services.metrics.snapshot().map(metric => metric.phase)).toEqual(["explore", "explore-loop", "explore-direct", "explore-retry"]);
    expect(limits).toEqual(Array(4).fill(4_096 + (reasoning ? REASONING_OUTPUT_HEADROOM_TOKENS : 0)));
  });
});

describe("tool capability caching", () => {
  const messages = [{ role: "user", content: "inspect a complex session" }] as LlmMessage[];
  const extraction = {
    modifiedFiles: [], readFiles: [], deletedFiles: [], errors: [], decisions: [], constraints: [], topics: [], timeline: [],
    mainGoal: "g", lastUserMessages: [], lastErrors: [], messageCount: 1,
  } as any;
  const model = { id: "probe-cache", provider: "openai", api: "openai-responses", contextWindow: 128_000, maxTokens: 128_000 } as any;
  const run = async (status: number, message: string) => {
    const notices: string[] = [];
    const services = createServices({
      llm: {
        complete: async (_model, body) => {
          if (Array.isArray((body as any).tools)) {
            const error = new Error(message) as Error & { status: number };
            error.status = status;
            throw error;
          }
          return {
            role: "assistant", content: [{ type: "text", text: '{"boundaries":[{"afterIndex":0,"topic":"done","priority":"normal","confidence":0.8}],"mainGoal":"g","sessionType":"implementation"}' }],
            usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }, stopReason: "stop", timestamp: Date.now(),
          } as any;
        },
      },
    });
    await exploreConversation(
      messages, extraction, model, { apiKey: "k" },
      undefined, undefined, undefined, undefined,
      message => { notices.push(message); }, services,
    );
    return {
      cached: services.toolSupport.get(["openai", "openai-responses", "", "probe-cache"].join("\0"), Date.now()),
      notices,
    };
  };

  it("classifies a transient rate limit without caching unsupported capability", async () => {
    const result = await run(429, "rate limited");
    expect(result.cached).toBeUndefined();
    expect(result.notices).toContain("Tool probe was rate limited; using direct exploration for this run");
  });

  it("caches and accurately reports an explicit unsupported-tools response", async () => {
    const result = await run(400, "tools are not supported by this endpoint");
    expect(result.cached).toBe(false);
    expect(result.notices).toContain("Tool calling is unsupported by this provider; using direct exploration for this run");
  });
});

describe("shouldExplore", () => {
  it("skips exploration for simple sessions", () => {
    const extraction: import("../packages/shared/src/types.ts").StructuredExtraction = {
      modifiedFiles: [{ path: "src/index.ts", toolCalls: 2, lastModifiedIndex: 5 }],
      readFiles: [], deletedFiles: [],
      errors: [], decisions: [], constraints: [], topics: [
        { startIndex: 0, endIndex: 5, primaryFile: "src/index.ts", type: "implementation", errorDensity: 0 },
      ], timeline: [], mainGoal: "simple task", lastUserMessages: [], lastErrors: [], messageCount: 10,
    };
    expect(shouldExplore(extraction)).toBe(false);
  });

  it("requires exploration for complex sessions", () => {
    const extraction: import("../packages/shared/src/types.ts").StructuredExtraction = {
      modifiedFiles: [
        { path: "src/auth.ts", toolCalls: 3, lastModifiedIndex: 10 },
        { path: "src/db.ts", toolCalls: 2, lastModifiedIndex: 15 },
        { path: "lib/utils.ts", toolCalls: 1, lastModifiedIndex: 20 },
        { path: "src/api.ts", toolCalls: 1, lastModifiedIndex: 25 },
      ],
      readFiles: [], deletedFiles: [],
      errors: [
        { index: 12, tool: "bash", message: "test failed", retryAttempted: true, resolved: false },
        { index: 18, tool: "bash", message: "build error", retryAttempted: false, resolved: false },
        { index: 22, tool: "bash", message: "lint error", retryAttempted: false, resolved: false },
      ], decisions: [
        { index: 5, type: "explicit", summary: "Use JWT", userResponse: "yes" },
        { index: 8, type: "implicit", summary: "Switch to PostgreSQL" },
        { index: 14, type: "explicit", summary: "Add logging", userResponse: "ok" },
        { index: 19, type: "implicit", summary: "Use bcrypt" },
      ], constraints: [], topics: [
        { startIndex: 0, endIndex: 5, primaryFile: "src/auth.ts", type: "implementation", errorDensity: 0 },
        { startIndex: 6, endIndex: 12, primaryFile: "src/db.ts", type: "debugging", errorDensity: 2 },
        { startIndex: 13, endIndex: 20, primaryFile: "lib/utils.ts", type: "implementation", errorDensity: 1 },
        { startIndex: 21, endIndex: 25, primaryFile: "src/api.ts", type: "review", errorDensity: 0 },
      ], timeline: [], mainGoal: "complex task", lastUserMessages: [], lastErrors: [], messageCount: 30,
    };
    expect(shouldExplore(extraction)).toBe(true);
  });
});
