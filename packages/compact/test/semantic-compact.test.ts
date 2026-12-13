import { describe, expect, test } from "bun:test";
import type { LlmMessage } from "../../shared/src/types";
import { collectToolEvidence } from "../src/utils/extraction";
import { estimateTokens } from "../../shared/src/utils/tokens";

describe("collectToolEvidence", () => {
  test("captures file modifications", () => {
    const messages: LlmMessage[] = [
      { role: "user", content: [{ type: "text", text: "Update the extension" }] },
      { role: "assistant", content: [{ type: "toolCall", id: "1", name: "edit", arguments: { path: "src/index.ts", oldText: "a", newText: "b" } }] },
      { role: "toolResult", toolCallId: "1", isError: false, content: [{ type: "text", text: "Applied 1 edit" }] },
    ];

    const { fileOps } = collectToolEvidence(messages);
    expect(fileOps.modified).toHaveLength(1);
    expect(fileOps.modified[0]?.path).toBe("src/index.ts");
  });

  test("captures tool errors", () => {
    const messages: LlmMessage[] = [
      { role: "user", content: [{ type: "text", text: "Run tests" }] },
      { role: "assistant", content: [{ type: "toolCall", id: "2", name: "bash", arguments: { command: "bun test" } }] },
      { role: "toolResult", toolCallId: "2", isError: true, content: [{ type: "text", text: "test failed" }] },
    ];

    const { errors } = collectToolEvidence(messages);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.tool).toBe("bash");
  });

  test("handles empty conversations", () => {
    const { fileOps, errors } = collectToolEvidence([]);
    expect(fileOps.modified).toHaveLength(0);
    expect(errors).toHaveLength(0);
  });
});

describe("estimateTokens", () => {
  test("returns a positive estimate", () => {
    expect(estimateTokens("hello world")).toBeGreaterThan(0);
  });
});
