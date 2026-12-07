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

const user = (content: string) => makeSessionEntry({ role: "user", content });
const res = (id: string) => makeSessionEntry({ role: "toolResult", toolCallId: id, content: id });
const calls = (...ids: string[]) =>
	makeSessionEntry({
		role: "assistant",
		content: ids.map((id) => ({ type: "toolCall" as const, id, name: "read", arguments: { path: `/${id}.ts` } })),
	});
const wrapper = (...ids: string[]) =>
	makeSessionEntry({
		role: "assistant",
		content: [
			{
				type: "toolCall" as const,
				id: "call_mtu",
				name: "multi_tool_use.parallel",
				arguments: {
					tool_uses: ids.map((id) => ({ id, recipient_name: "functions.read", parameters: { path: `/${id}.ts` } })),
				},
			},
		],
	});

describe("guardToolCallBoundary", () => {
	const pair = [user("msg1"), calls("tc1"), res("tc1"), user("msg2")];
	const twoPairs = [user("msg0"), calls("tc0"), res("tc0"), calls("tc1"), res("tc1"), user("msg1")];
	it.each([
		["pulls back to the toolCall when a kept toolResult's toolCall is compacted", pair, 2, 1],
		["does not change keepFrom when the pair is fully inside the compacted region", pair, 3, 3],
		["does not change keepFrom when the pair is fully inside the kept region", pair, 1, 1],
		[
			"handles multiple toolCalls in one assistant message",
			[user("msg1"), calls("tc1", "tc2"), res("tc1"), res("tc2"), user("msg2")],
			3,
			1,
		],
		["pulls back only to the nearest toolCall before the boundary", twoPairs, 4, 3],
		["pulls back to the assistant when an earlier pair stays compacted", twoPairs, 2, 1],
		["returns keepFrom unchanged when keepFrom is 0", [user("msg1")], 0, 0],
		["returns keepFrom unchanged when keepFrom >= msgs.length", [user("msg1")], 5, 5],
		[
			"pulls back when the multi_tool_use.parallel wrapper is compacted but the nested result is kept",
			[user("msg1"), wrapper("tc1"), res("tc1"), user("msg2")],
			2,
			1,
		],
		[
			"handles multiple nested tool_uses inside multi_tool_use.parallel",
			[user("msg1"), wrapper("tc1", "tc2"), res("tc1"), res("tc2"), user("msg2")],
			3,
			1,
		],
	] as [string, SessionMessageEntry[], number, number][])("%s", (_name, msgs, keepFrom, expected) => {
		expect(guardToolCallBoundary(msgs, keepFrom)).toBe(expected);
	});
});
