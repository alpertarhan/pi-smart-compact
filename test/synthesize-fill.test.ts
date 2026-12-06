import { describe, expect, it } from "bun:test";
import { buildSinglePassRequest } from "../src/phases/synthesize.ts";
import type { StructuredExtraction } from "../packages/shared/src/types.ts";

const extraction: StructuredExtraction = {
  modifiedFiles: [{ path: "src/MARKER_FILE.tsx", toolCalls: 1, lastModifiedIndex: 1 }], readFiles: [], deletedFiles: [],
  errors: [], decisions: [], constraints: [], topics: [], timeline: [],
  mainGoal: "MARKER_GOAL_TEXT", lastUserMessages: [], lastErrors: [], messageCount: 1,
};
const model = { provider: "test", id: "m", api: "test-api", baseUrl: "", maxTokens: 200_000, contextWindow: 200_000, input: ["text"] } as never;

function suffix(convText: string, prevContext: string): string {
  const request = buildSinglePassRequest(convText, extraction, null, prevContext, model, 1_000);
  const messages = request.context.messages as Array<{ content: Array<{ text: string }> }>;
  return messages.map((message) => message.content.map((block) => block.text).join("")).join("\n");
}

describe("synthesise single-pass prompt filling", () => {
  it("inserts the exact supplied conversation and previous context", () => {
    const out = suffix("CONV_TEXT_MARKER", "PREV_CONTEXT_MARKER");
    expect(out).toContain("CONV_TEXT_MARKER");
    expect(out).toContain("PREV_CONTEXT_MARKER");
  });

  it("inserts the extraction context built from the extraction", () => {
    const out = suffix("x", "");
    expect(out).toContain("src/MARKER_FILE.tsx");
  });
});
