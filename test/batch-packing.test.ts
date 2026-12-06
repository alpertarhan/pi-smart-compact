import { describe, expect, it } from "bun:test";
import { PROFILES } from "../packages/shared/src/constants.ts";
import { createBatches } from "../src/utils/helpers.ts";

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
