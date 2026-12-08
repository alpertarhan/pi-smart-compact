import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { readDamageReports } from "../src/utils/damage.ts";
import { damageReportsFile } from "../../shared/src/infra/paths.ts";
import { RUNTIME_LOG_MAX_BYTES } from "../../shared/src/constants.ts";

let prevHome: string | undefined;
beforeEach(() => {
  prevHome = process.env.HOME;
  process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "sc-damage-"));
});
afterEach(() => { process.env.HOME = prevHome; });

const write = (text: string) => {
  fs.mkdirSync(path.dirname(damageReportsFile()), { recursive: true });
  fs.writeFileSync(damageReportsFile(), text);
};

describe("readDamageReports", () => {
  it("is empty without a log", () => {
    expect(readDamageReports()).toEqual([]);
  });

  it("keeps runId and damageScore and skips bad lines", () => {
    write([
      JSON.stringify({ runId: "a", damageScore: 10, summary: "x" }),
      "{not json",
      JSON.stringify({ runId: "b" }),
      JSON.stringify({ runId: "c", damageScore: 60 }),
      "",
    ].join("\n"));
    expect(readDamageReports()).toEqual([{ runId: "a", damageScore: 10 }, { runId: "c", damageScore: 60 }]);
  });

  it("reads only the last RUNTIME_LOG_MAX_BYTES and drops the partial first line", () => {
    const old = JSON.stringify({ runId: "old", damageScore: 1 }) + "\n";
    const pad = JSON.stringify({ runId: "pad", damageScore: 2, summary: "x".repeat(1000) }) + "\n";
    const tail = JSON.stringify({ runId: "new", damageScore: 3 }) + "\n";
    const padCount = Math.ceil(RUNTIME_LOG_MAX_BYTES / pad.length);
    write(old + pad.repeat(padCount) + tail);
    const rows = readDamageReports();
    expect(rows.at(-1)).toEqual({ runId: "new", damageScore: 3 });
    expect(rows.some((row) => row.runId === "old")).toBe(false);
  });
});
