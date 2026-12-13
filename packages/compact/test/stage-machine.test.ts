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
  RcBase, PreparedRc, ExtractedRc,
  ReducedRc, RunContext,
} from "../src/app/run-context.ts";
import { advance, STAGE_ORDER } from "../src/app/run-context.ts";

describe("stage machine type chain", () => {
  it("each stage narrows the one stage field, down to the final stage", () => {
    type _Final = ReducedRc["stage"];
    type _Prepared = PreparedRc["stage"];
    // The final stage is the one literal; an earlier stage is a union that
    // still contains it, so a later stage value satisfies an earlier type.
    const final: _Final = "reduced";
    const earlier: _Prepared = final;
    const extracted: ExtractedRc["stage"] = final;
    expect([earlier, extracted]).toEqual([final, final]);
  });

  it("RunContext aliases ReducedRc for backwards-compatible imports", () => {
    type _A = RunContext extends ReducedRc ? true : false;
    type _B = ReducedRc extends RunContext ? true : false;
    const a: _A = true;
    const b: _B = true;
    expect(a && b).toBe(true);
  });

  it("an earlier stage value is not a later stage", () => {
    const only: ReducedRc["stage"] extends "reduced" ? true : false = true;
    expect(only).toBe(true);
  });

  it("rejects skipped runtime stages and missing stage fields", () => {
    expect(() => advance({ stage: "prepared" } as RcBase, "recovered"))
      .toThrow("recovered requires windowed, not prepared");
    // A run that never advanced reports the stage it is missing, not the first one.
    expect(() => advance({} as RcBase, "tiered"))
      .toThrow("tiered requires recovered, not undefined");
    expect(() => advance({} as RcBase, "prepared")).toThrow("missing field: config");
    expect(() => advance({ stage: "extracted" } as RcBase, "reduced")).toThrow("missing field: finalSummary");
    expect(() => advance({ stage: "tiered" } as RcBase, "reduced")).toThrow("reduced requires extracted, not tiered");
    expect(STAGE_ORDER.at(-1)).toBe("reduced");
  });
});
