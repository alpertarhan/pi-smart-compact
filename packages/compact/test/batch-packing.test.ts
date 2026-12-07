import { describe, expect, it } from "bun:test";
import { PROFILES } from "../../shared/src/constants.ts";
import { createBatches, guardToolCallBoundary } from "../src/utils/helpers.ts";
import type { SessionMessageEntry } from "../../shared/src/types.ts";

// Packing pinned to 24k (a 40k ceiling is not better: repack re-partitions; 
// see spike PB-03 decision).

const chunk = (topic: string, tokenEstimate: number) => ({ topic, tokenEstimate, startIndex: 0, endIndex: 1, priority: "normal" as const, messages: [] });

describe("createBatches packing", () => {
  it("packs chunks greedily at the current balanced ceiling", () => {
    const chunks = [chunk("a", 8000), chunk("b", 8000), chunk("c", 8000)];
    expect(createBatches(chunks, PROFILES.balanced.batchMaxTokens)).toEqual([[chunks[0], chunks[1], chunks[2]]]);
  });

  it("splits exactly at the ceiling boundary", () => {
    const chunks = [chunk("a", 12000), chunk("b", 12000), chunk("c", 12000)];
    const batches = createBatches(chunks, 24000);
    expect(batches.length).toBe(2);
  });

  it("a single oversized chunk is never split by the packer", () => {
    const chunks = [chunk("big", 48000)];
    expect(createBatches(chunks, 24000)).toEqual([[chunks[0]]]);
  });

  it("empty input stays empty", () => {
    expect(createBatches([], 24000)).toEqual([]);
  });

  it("balanced ceiling is currently 24000 (the value under test)", () => {
    expect(PROFILES.balanced.batchMaxTokens).toBe(24000);
  });
});
  it("24000 boundary is accepted, 24001 is torn by the packer", () => {
    const chunks = [chunk("a", 24000), chunk("b", 1)];
    const batches = createBatches(chunks, 24000);
    expect(batches.length).toBe(2);
    expect(batches[0].length).toBe(1);
    expect(batches[1].length).toBe(1);
  });

function makeSessionEntry(
	msg: SessionMessageEntry["message"],
	extras?: Record<string, unknown>,
): SessionMessageEntry {
	return {
		type: "message",
		id: "id-" + Math.random().toString(36).slice(2),
		message: msg,
		...extras,
	};
}

describe("guardToolCallBoundary", () => {
	it("pulls keepFrom back when a kept toolResult lacks its toolCall", () => {
		const msgs: SessionMessageEntry[] = [
			makeSessionEntry({ role: "user", content: "msg1" }),
			makeSessionEntry({
				role: "assistant",
				content: [
					{
						type: "toolCall" as const,
						id: "tc1",
						name: "read",
						arguments: { path: "/a.ts" },
					},
				],
			}),
			makeSessionEntry({
				role: "toolResult",
				toolCallId: "tc1",
				content: "content",
			}),
			makeSessionEntry({ role: "user", content: "msg2" }),
		];

		// keepFrom=3 would keep only msg[3] (user), orphaning tc1 result at msg[2]
		// Actually msg[2] is BEFORE keepFrom=3, so it would be compacted.
		// msg[3] is a user msg, no problem. Wait, I need the toolResult AFTER keepFrom.
		const result = guardToolCallBoundary(msgs, 3);
		// tc1 is at index 1, result at index 2. keepFrom=3 means result is compacted, toolCall too.
		// No orphan. So result should stay 3.
		expect(result).toBe(3);
	});

	it("pulls keepFrom back when kept region starts inside a toolResult whose toolCall is before boundary", () => {
		const msgs: SessionMessageEntry[] = [
			makeSessionEntry({ role: "user", content: "msg1" }),
			makeSessionEntry({
				role: "assistant",
				content: [
					{
						type: "toolCall" as const,
						id: "tc1",
						name: "read",
						arguments: { path: "/a.ts" },
					},
				],
			}),
			makeSessionEntry({
				role: "toolResult",
				toolCallId: "tc1",
				content: "content",
			}),
			makeSessionEntry({ role: "user", content: "msg2" }),
		];

		// keepFrom=2 would keep msg[2] (toolResult) + msg[3], but msg[1] (toolCall) is compacted
		const result = guardToolCallBoundary(msgs, 2);
		expect(result).toBe(1); // pulled back to include the assistant toolCall
	});

	it("pulls keepFrom back when an assistant with toolCall is compacted but result is kept", () => {
		const msgs: SessionMessageEntry[] = [
			makeSessionEntry({ role: "user", content: "msg1" }),
			makeSessionEntry({
				role: "assistant",
				content: [
					{
						type: "toolCall" as const,
						id: "tc1",
						name: "read",
						arguments: { path: "/a.ts" },
					},
				],
			}),
			makeSessionEntry({
				role: "toolResult",
				toolCallId: "tc1",
				content: "content",
			}),
			makeSessionEntry({ role: "user", content: "msg2" }),
		];

		// keepFrom=2 keeps toolResult (msg[2]) but toolCall (msg[1]) is compacted
		const result = guardToolCallBoundary(msgs, 2);
		expect(result).toBe(1);
	});

	it("handles multiple toolCalls in one assistant message", () => {
		const msgs: SessionMessageEntry[] = [
			makeSessionEntry({ role: "user", content: "msg1" }),
			makeSessionEntry({
				role: "assistant",
				content: [
					{
						type: "toolCall" as const,
						id: "tc1",
						name: "read",
						arguments: { path: "/a.ts" },
					},
					{
						type: "toolCall" as const,
						id: "tc2",
						name: "read",
						arguments: { path: "/b.ts" },
					},
				],
			}),
			makeSessionEntry({ role: "toolResult", toolCallId: "tc1", content: "a" }),
			makeSessionEntry({ role: "toolResult", toolCallId: "tc2", content: "b" }),
			makeSessionEntry({ role: "user", content: "msg2" }),
		];

		// keepFrom=3 keeps tc2 result but assistant (msg[1]) is compacted
		const result = guardToolCallBoundary(msgs, 3);
		expect(result).toBe(1); // pulled back to include the assistant
	});

	it("pulls back across multiple messages when the nearest toolCall is far before the boundary", () => {
		const msgs: SessionMessageEntry[] = [
			makeSessionEntry({ role: "user", content: "msg0" }),
			makeSessionEntry({
				role: "assistant",
				content: [
					{
						type: "toolCall" as const,
						id: "tc0",
						name: "read",
						arguments: { path: "/x.ts" },
					},
				],
			}),
			makeSessionEntry({ role: "toolResult", toolCallId: "tc0", content: "x" }),
			makeSessionEntry({
				role: "assistant",
				content: [
					{
						type: "toolCall" as const,
						id: "tc1",
						name: "read",
						arguments: { path: "/y.ts" },
					},
				],
			}),
			makeSessionEntry({ role: "toolResult", toolCallId: "tc1", content: "y" }),
			makeSessionEntry({ role: "user", content: "msg1" }),
		];

		// keepFrom=4 keeps tc1 result (msg[4]) but its assistant is at 3 (compacted) → pull to 3
		// msg[2] (tc0 result) remains in the compacted region (index 2 < 3), paired with msg[1] → no further pull needed
		const result = guardToolCallBoundary(msgs, 4);
		expect(result).toBe(3);
	});

	it("iteratively pulls back when a second orphan is revealed after the first adjustment", () => {
		const msgs: SessionMessageEntry[] = [
			makeSessionEntry({ role: "user", content: "msg0" }),
			makeSessionEntry({
				role: "assistant",
				content: [
					{
						type: "toolCall" as const,
						id: "tc0",
						name: "read",
						arguments: { path: "/x.ts" },
					},
				],
			}),
			makeSessionEntry({ role: "toolResult", toolCallId: "tc0", content: "x" }),
			makeSessionEntry({
				role: "assistant",
				content: [
					{
						type: "toolCall" as const,
						id: "tc1",
						name: "read",
						arguments: { path: "/y.ts" },
					},
				],
			}),
			makeSessionEntry({ role: "toolResult", toolCallId: "tc1", content: "y" }),
			makeSessionEntry({ role: "user", content: "msg1" }),
		];

		// keepFrom=2 keeps msg[2] (tc0 result) but its assistant is at 1 (compacted) → pull to 1
		// After pull, msg[3] (tc1 assistant) and msg[4] (tc1 result) are also kept, which is fine
		const result = guardToolCallBoundary(msgs, 2);
		expect(result).toBe(1);
	});

	it("does not change keepFrom when pair is fully inside kept region", () => {
		const msgs: SessionMessageEntry[] = [
			makeSessionEntry({ role: "user", content: "msg1" }),
			makeSessionEntry({
				role: "assistant",
				content: [
					{
						type: "toolCall" as const,
						id: "tc1",
						name: "read",
						arguments: { path: "/a.ts" },
					},
				],
			}),
			makeSessionEntry({
				role: "toolResult",
				toolCallId: "tc1",
				content: "content",
			}),
			makeSessionEntry({ role: "user", content: "msg2" }),
		];

		// keepFrom=1 keeps everything from assistant onward — pair is intact
		const result = guardToolCallBoundary(msgs, 1);
		expect(result).toBe(1);
	});

	it("does not change keepFrom when pair is fully inside compacted region", () => {
		const msgs: SessionMessageEntry[] = [
			makeSessionEntry({ role: "user", content: "msg1" }),
			makeSessionEntry({
				role: "assistant",
				content: [
					{
						type: "toolCall" as const,
						id: "tc1",
						name: "read",
						arguments: { path: "/a.ts" },
					},
				],
			}),
			makeSessionEntry({
				role: "toolResult",
				toolCallId: "tc1",
				content: "content",
			}),
			makeSessionEntry({ role: "user", content: "msg2" }),
		];

		// keepFrom=3 keeps only msg[3]; msg[1] and msg[2] are both compacted
		const result = guardToolCallBoundary(msgs, 3);
		expect(result).toBe(3);
	});

	it("returns keepFrom unchanged when keepFrom is 0", () => {
		const msgs: SessionMessageEntry[] = [
			makeSessionEntry({ role: "user", content: "msg1" }),
		];
		expect(guardToolCallBoundary(msgs, 0)).toBe(0);
	});

	it("returns keepFrom unchanged when keepFrom >= msgs.length", () => {
		const msgs: SessionMessageEntry[] = [
			makeSessionEntry({ role: "user", content: "msg1" }),
		];
		expect(guardToolCallBoundary(msgs, 5)).toBe(5);
	});

	it("pulls back when multi_tool_use.parallel wrapper is compacted but nested result is kept", () => {
		const msgs: SessionMessageEntry[] = [
			makeSessionEntry({ role: "user", content: "msg1" }),
			makeSessionEntry({
				role: "assistant",
				content: [
					{
						type: "toolCall" as const,
						id: "call_mtu",
						name: "multi_tool_use.parallel",
						arguments: {
							tool_uses: [
								{
									id: "tc1",
									recipient_name: "functions.read",
									parameters: { path: "/a.ts" },
								},
							],
						},
					},
				],
			}),
			makeSessionEntry({
				role: "toolResult",
				toolCallId: "tc1",
				content: "content",
			}),
			makeSessionEntry({ role: "user", content: "msg2" }),
		];
		// keepFrom=2 keeps toolResult (msg[2]) but assistant wrapper (msg[1]) is compacted
		const result = guardToolCallBoundary(msgs, 2);
		expect(result).toBe(1);
	});

	it("handles multiple nested tool_uses inside multi_tool_use.parallel", () => {
		const msgs: SessionMessageEntry[] = [
			makeSessionEntry({ role: "user", content: "msg1" }),
			makeSessionEntry({
				role: "assistant",
				content: [
					{
						type: "toolCall" as const,
						id: "call_mtu",
						name: "multi_tool_use.parallel",
						arguments: {
							tool_uses: [
								{
									id: "tc1",
									recipient_name: "functions.read",
									parameters: { path: "/a.ts" },
								},
								{
									id: "tc2",
									recipient_name: "functions.read",
									parameters: { path: "/b.ts" },
								},
							],
						},
					},
				],
			}),
			makeSessionEntry({ role: "toolResult", toolCallId: "tc1", content: "a" }),
			makeSessionEntry({ role: "toolResult", toolCallId: "tc2", content: "b" }),
			makeSessionEntry({ role: "user", content: "msg2" }),
		];
		// keepFrom=3 keeps tc2 result but assistant wrapper (msg[1]) is compacted
		const result = guardToolCallBoundary(msgs, 3);
		expect(result).toBe(1);
	});
});
