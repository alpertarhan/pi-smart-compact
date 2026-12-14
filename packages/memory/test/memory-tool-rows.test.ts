import { describe, expect, it } from "bun:test";
import { renderSaveRow } from "../src/app/memory-tool-rows.ts";

const theme: any = new Proxy({}, { get: () => (...args: unknown[]) => String(args.at(-1)) });

describe("renderSaveRow", () => {
  it("says a refused resolve deleted nothing and can be retried", () => {
    const row = renderSaveRow(
      { content: [{ type: "text", text: "Hindsight: NOT deleted" }], details: { remote: { state: "pending", documentId: "psc-cg-x" } } } as never,
      false, theme, { isError: false },
    );
    const text = row.render(120).join("\n");
    expect(text).toContain("not deleted");
    expect(text).toContain("retry");
    expect(text).not.toContain("delete pending remotely");
  });
});
