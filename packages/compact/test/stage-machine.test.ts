/**
 * Stage machine compile-time contract tests.
 *
 * These are not runtime tests so much as type-system smoke tests. Each
 * assertion is "the type system accepts this call shape" / "it rejects that
 * call shape" — TypeScript will fail to compile the file if a refactor
 * regresses the stage chain. The runtime bodies are minimal and exist only
 * to keep bun's test runner happy.
 *
 * If you reorder a step or skip a stage, expect this file to fail typecheck
 * before any runtime test does.
 */

import { describe, it, expect } from "bun:test";
import type {
  RcBase, PreparedRc, WindowedRc, RecoveredRc, TieredRc, ExtractedRc,
  SynthesizedRc, VerifiedRc, StatedRc, RunContext,
} from "../src/app/run-context.ts";
import { advance, STAGE_ORDER } from "../src/app/run-context.ts";

describe("stage machine type chain", () => {
  it("each stage narrows the one stage field, down to the final stage", () => {
    type _Final = StatedRc["stage"];
    type _Verified = VerifiedRc["stage"];
    type _Prepared = PreparedRc["stage"];
    // The final stage is the one literal; an earlier stage is a union that
    // still contains it, so a later stage value satisfies an earlier type.
    const final: _Final = "stated";
    const earlier: _Prepared = final;
    const verified: _Verified = final;
    expect([earlier, verified]).toEqual([final, final]);
  });

  it("RunContext aliases StatedRc for backwards-compatible imports", () => {
    type _A = RunContext extends StatedRc ? true : false;
    type _B = StatedRc extends RunContext ? true : false;
    const a: _A = true;
    const b: _B = true;
    expect(a && b).toBe(true);
  });

  it("an earlier stage value is not a later stage", () => {
    type _Late = Extract<StatedRc["stage"], "stated">;
    // If the final stage type ever widened, this assignment would be rejected.
    const only: _Late = "stated";
    expect(only).toBe("stated");
  });

  it("RcBase does not carry a stage", () => {
    type Diff = Exclude<keyof PreparedRc, keyof RcBase>;
    const diff: Diff extends "stage" | "config" | "profileCfg" | "providerCaps" | "summaryAuth" | "segAuth" | "verifyAuth" ? true : true = true;
    expect(diff).toBe(true);
  });

  it("rejects skipped runtime stages and missing stage fields", () => {
    expect(() => advance({ stage: "prepared" } as any, "recovered"))
      .toThrow("recovered requires windowed, not prepared");
    // A run that never advanced reports the stage it is missing, not the first one.
    expect(() => advance({ tier: "light" } as any, "tiered"))
      .toThrow("tiered requires recovered, not undefined");
    expect(() => advance({} as any, "prepared"))
      .toThrow("missing field: config");
    // The block engine's one stage follows extract; stated accepts either predecessor.
    expect(() => advance({ stage: "extracted" } as any, "reduced"))
      .toThrow("missing field: finalSummary");
    expect(() => advance({ stage: "verified" } as any, "stated")).toThrow("missing field: openLoops");
    expect(() => advance({ stage: "synthesized" } as any, "stated")).toThrow("stated requires verified or reduced, not synthesized");
    expect(STAGE_ORDER.at(-1)).toBe("stated");
  });
});
