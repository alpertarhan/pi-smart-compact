import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { extractWithCache } from "../src/app/steps/extract.ts";
import { buildState } from "../src/app/steps/state.ts";
import { verifyAndPatch } from "../src/app/steps/verify.ts";
import { summarizeConversation } from "../src/app/steps/synthesize.ts";
import { setLlmClient, resetLlmClient } from "../src/infra/llm-client.ts";
import type { LlmMessage } from "../../shared/src/types.ts";
import type { TieredRc } from "../src/app/run-context.ts";
import { makeTieredRc } from "./fixtures.ts";

// Shape of a real 11.0.0-rc.1 compaction: a codemode syntax error, fixed one
// call later by a script with different code, stayed in the unresolved list
// and was re-injected into the kept summary as an open problem under Blocked.
describe("a fixed error must not cost the model summary", () => {
  let home: string;
  const previousHome = process.env.HOME;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "smart-compact-floor-"));
    process.env.HOME = home;
  });
  afterEach(() => {
    resetLlmClient();
    process.env.HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const messages: LlmMessage[] = [
    { role: "user", content: "Fix the publish script so the changelog link is absolute." } as LlmMessage,
    { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "codemode", arguments: { code: "const run = (c) => tools.bash({ command: c });\ntext(\"unterminated" } }] } as unknown as LlmMessage,
    { role: "toolResult", toolCallId: "c1", isError: true, content: "Script error:\nSyntaxError: unexpected end of string\n    at codemode.js:2:6\n\nNo tool calls were made." } as LlmMessage,
    { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "write", arguments: { path: "CHANGELOG.md", content: "# Changelog\n" } }] } as unknown as LlmMessage,
    { role: "toolResult", toolCallId: "c2", content: "Wrote CHANGELOG.md" } as LlmMessage,
    { role: "assistant", content: [{ type: "toolCall", id: "c3", name: "codemode", arguments: { code: "const run = (c) => tools.bash({ command: c });\ntext(await run(\"git diff --stat\"));" } }] } as unknown as LlmMessage,
    { role: "toolResult", toolCallId: "c3", content: "Script completed\nOutput:\n CHANGELOG.md | 2 +-" } as LlmMessage,
    { role: "user", content: "Ship it." } as LlmMessage,
  ];

  const modelSummary = [
    "## Goal",
    "Fix the publish script so the changelog link is absolute.",
    "",
    "## Constraints & Preferences",
    "- Keep the diff small.",
    "",
    "## Progress",
    "### Done",
    "- CHANGELOG.md updated with the absolute link.",
    "### In Progress",
    "- None.",
    "### Blocked",
    "- None.",
    "",
    "## Key Decisions",
    "- None recorded.",
    "",
    "## Files Modified",
    "- CHANGELOG.md",
    "",
    "## Files Read",
    "- None.",
    "",
    "## Files Deleted",
    "- None.",
    "",
    "## Open Loops",
    "- None.",
    "",
    "## Next Steps",
    "1. Merge the fix.",
    "",
  ].join("\n");

  it("does not re-open a fixed error in the kept summary", async () => {
    setLlmClient({ complete: async () => ({ role: "assistant", content: [{ type: "text", text: modelSummary }], stopReason: "stop", usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 } } as unknown as AssistantMessage) });
    const rc = makeTieredRc(messages);
    rc.totalTokens = 50_000;
    rc.compactionPlan = { summaryBudgetTokens: 6_000, retainedTokens: 1_000, fixedContextTokens: 0, targetAfterTokens: 45_000, projectedAfterTokens: 10_000, projectedSavedTokens: 40_000, projectedYield: 0.8 } as unknown as NonNullable<TieredRc["compactionPlan"]>;
    const synthesized = await summarizeConversation(extractWithCache(rc));
    const stated = buildState(await verifyAndPatch(synthesized));
    // The run may repair the summary, but a fixed error is not an open problem.
    expect(stated.finalSummary).toContain("CHANGELOG.md updated with the absolute link.");
    expect(stated.finalSummary).not.toContain("Unresolved error:");
    expect(stated.finalSummary).toContain("### Blocked\n- None.");
    expect(stated.finalSummary).toContain("Resolved error: Script error: SyntaxError");
  });
});
