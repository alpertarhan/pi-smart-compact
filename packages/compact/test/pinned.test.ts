import { describe, it, expect } from "bun:test";
import { emptyBlock } from "../src/engine/block.ts";
import { renderHandoff } from "../src/engine/render.ts";

function render(pinnedPaths: string[], read = ["lib/b.ts"], modified = ["src/a.ts"]) {
  return renderHandoff(emptyBlock(), {
    budgetTokens: 3000, pinned: new Set(), pinnedPaths, files: { modified, read, deleted: [] },
    anchors: [], knownPaths: new Set(), knownCommands: new Set(), backup: null,
    done: [], inFlight: [], next: [], unreduced: null,
  }).summary;
}
const BASE = render([]);

describe("pinned paths in the block handoff", () => {
  it("returns the summary unchanged when no paths are pinned", () => {
    expect(BASE).toContain("- lib/b.ts");
    expect(BASE).not.toContain("Pinned:");
  });

  it("is a no-op when every pinned path is already mentioned", () => {
    expect(render(["src/a.ts", "lib/b.ts"])).toBe(BASE);
  });

  it("is case-insensitive when checking presence", () => {
    // BASE already mentions src/a.ts; a differently-cased pin must not duplicate it.
    expect(render(["SRC/A.TS"])).toBe(BASE);
  });

  it("appends missing pinned paths to Files Read", () => {
    const out = render(["src/auth.ts", "config/secrets.env"]);
    expect(out.toLowerCase()).toContain("src/auth.ts");
    expect(out.toLowerCase()).toContain("config/secrets.env");
    // existing structure preserved
    expect(out).toContain("## Goal");
    expect(out).toContain("## Files Modified");
  });

  it("creates a Files Read section when absent", () => {
    const out = render(["pinned/x.ts"], []);
    expect(out.toLowerCase()).toContain("pinned/x.ts");
    expect(out).toContain("## Files Read");
  });

  it("keeps pins ahead of a long tail without duplicating or injecting sections", () => {
    const out = render(["src/a.ts", "Src/A.ts", "tools/deploy.ts", "notes\n## Goal"], [],
      ["src/a.ts", ...Array.from({ length: 750 }, (_, i) => "generated/" + i + ".ts")]);
    expect(out.match(/src\/a\.ts/gi)).toHaveLength(1);
    expect(out).toContain("tools/deploy.ts");
    expect(out.match(/^## Goal$/gm)).toHaveLength(1);
  });

  it("reserves room for a pinned read before an oversized list of modified files", () => {
    const out = render(["lib/b.ts"], ["lib/b.ts"], Array.from({ length: 600 }, (_, i) => "build/" + i + ".ts"));
    expect(out.split("## Files Read")[1]).toContain("- lib/b.ts");
  });

  it("keeps whole pins that fit the handoff even when they exceed the ordinary file share", () => {
    const paths = Array.from({ length: 90 }, (_, i) => "packages/ledger/service-" + i + ".ts");
    const out = render([...paths, "docs/required.md"], paths.slice(45), paths.slice(0, 45));
    for (const path of paths) expect(out).toContain("- " + path + "\n");
    expect(out).toContain("- Pinned: docs/required.md\n");
  });

  it("skips empty / whitespace-only pinned entries", () => {
    const out = render(["", "   ", "real/file.ts"]);
    expect(out.toLowerCase()).toContain("real/file.ts");
    // empty entries must not produce empty bullets
    expect(out.match(/^- $/m)).toBeNull();
    expect(out.match(/^- {2,}$/m)).toBeNull();
  });
});
