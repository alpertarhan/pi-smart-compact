import { describe, expect, it } from "bun:test";
import { VerificationGateError, verificationFailureMessage } from "../src/domain/error-classes.ts";
import type { VerificationGap, VerificationResult } from "../src/types.ts";

// Pin the exact user-visible message (regression guard for 1bf1ea2): the
// seam move dropped the opening parenthesis and the three formatted gap
// findings. Base text: "Verification gate rejected summary (55/100, 2
// unresolved gaps): Missing modified file: src/a.ts; Missing read file: docs/b.md".

const gap = (kind: VerificationGap["kind"], extra: Record<string, unknown>) =>
  ({ kind, ...extra } as unknown as VerificationGap);

describe("VerificationGateError message (full text pin)", () => {
  it("keeps opening parenthesis and formats gap findings", () => {
    const result: VerificationResult = {
      ok: false,
      score: 55,
      initialScore: 0,
      gaps: [
        gap("missing-file", { path: "src/a.ts" }),
        gap("missing-read-file", { path: "docs/b.md" }),
      ],
      summary: "",
      sections: [],
      contradictions: [],
      hallucinations: [],
    };
    expect(verificationFailureMessage(result)).toBe(
      "Verification gate rejected summary (55/100, 2 unresolved gaps): Missing modified file: src/a.ts; Missing read file: docs/b.md",
    );
  });

  it("keeps singular gap wording", () => {
    const result: VerificationResult = {
      ok: false,
      score: 90,
      initialScore: 0,
      gaps: [gap("missing-file", { path: "src/a.ts" })],
      summary: "",
      sections: [],
      contradictions: [],
      hallucinations: [],
    };
    expect(verificationFailureMessage(result)).toBe(
      "Verification gate rejected summary (90/100, 1 unresolved gap): Missing modified file: src/a.ts",
    );
  });

  it("is null for a passing result", () => {
    const result: VerificationResult = {
      ok: true,
      score: 100,
      initialScore: 0,
      gaps: [],
      summary: "",
      sections: [],
      contradictions: [],
      hallucinations: [],
    };
    expect(verificationFailureMessage(result)).toBeNull();
  });

  it("the class instance carries the same full message", () => {
    const result: VerificationResult = {
      ok: false,
      score: 55,
      initialScore: 0,
      gaps: [gap("missing-file", { path: "src/a.ts" })],
      summary: "",
      sections: [],
      contradictions: [],
      hallucinations: [],
    };
    const err = new VerificationGateError(result, 0, "post-synthesis");
    expect(err.message).toBe(verificationFailureMessage(result));
    expect(err.name).toBe("VerificationGateError");
  });
});
