import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { damageReportsFile } from "../../shared/src/infra/paths.ts";
import type { RunContext } from "../src/app/run-context.ts";
import { runDamageDetection } from "../src/app/steps/persist.ts";
import { contextMessageEntries } from "../src/infra/ai-messages.ts";
import { readDamageReports } from "../src/utils/damage.ts";
import { makeCompactionEntry, useTempHome } from "./fixtures.ts";

const details = {
  runId: "run-previous", method: "eesv", profile: "balanced", totalMessages: 20,
  modifiedFiles: [], readFiles: [], topics: [],
};
const compact = makeCompactionEntry("compact", { firstKeptEntryId: "old", details });
const at = "2026-01-01T00:00:00.000Z";
const user = (id: string, content = "continue"): SessionEntry => ({
  type: "message", id, parentId: null, timestamp: at, message: { role: "user", content, timestamp: 0 },
});
const turns = (count: number) => Array.from({ length: count }, (_, n) => user("turn-" + n));

function run(entries: SessionEntry[], keepFrom = 0, projectId = "unknown") {
  const branch = entries.map((entry, i) => ({ ...entry, parentId: entries[i - 1]?.id ?? null }));
  const warnings: string[] = [];
  runDamageDetection({
    branch, msgs: contextMessageEntries(branch), keepFrom, sessionId: "test", projectId,
    notify: (text: string) => warnings.push(text), vlog: () => {},
  } as unknown as RunContext);
  return warnings;
}

async function expectReport(damageScore: number) {
  for (let i = 0; i < 50 && !readDamageReports().length; i++) await Bun.sleep(10);
  expect(readDamageReports()).toEqual([{ runId: "run-previous", damageScore }]);
}

describe("damage observation window", () => {
  useTempHome("sc-damage-window-");

  it("scores the first 15 projected messages after the last compaction, not the next retained tail", async () => {
    const warnings = run([
      makeCompactionEntry("earlier", { details: { ...details, runId: "run-earlier" } }),
      user("old", "you forgot retained history"), compact,
      user("edit"), user("drop", "you forgot omitted text"), ...turns(13),
      user("15", "you forgot the fifteenth"), user("16", "you forgot the sixteenth"), user("17"), user("18"),
      { type: "context_edit", id: "change", parentId: null, timestamp: at, targetId: "edit", replacement: { content: "you forgot the first" } },
      { type: "context_edit", id: "omit", parentId: null, timestamp: at, targetId: "drop", replacement: null },
    ], 17, "test-project");
    await expectReport(50);
    expect(warnings[0]).toContain("2 user complaint(s)");
  });

  it("does not count retained turns, custom messages, injections or summaries toward the minimum", () => {
    const noise: SessionEntry[] = [
      user("old", "you forgot retained history"), compact,
      { type: "custom_message", id: "ext", parentId: null, timestamp: at, customType: "notice", display: true, content: "you forgot custom" },
      user("event", "<process_event>you forgot an event"),
      user("bridge", "Native compaction continuity bridge: you forgot a hint"),
      user("summary", "The conversation history before this point was compacted. <summary>you forgot</summary>"),
      user("first", "you forgot my request"), user("second"),
    ];
    expect(run(noise)).toEqual([]);
    expect(run([...noise, user("third")])[0]).toContain("1 user complaint(s)");
  });

  it("ignores synthesized shell output and logs a clean three-message window", async () => {
    const shell: SessionEntry = {
      type: "message", id: "shell", parentId: null, timestamp: at,
      message: { role: "bashExecution", command: "echo test", output: "you forgot", exitCode: 0, cancelled: false, truncated: false, timestamp: 0 },
    };
    run([compact, shell, ...turns(3)], 0, "test-project");
    await expectReport(0);
  });

  it("does not score old, edited-away, omitted or late complaints", () => {
    const entries: SessionEntry[] = [
      user("old", "you forgot retained history"), compact, user("edit", "you forgot original"),
      user("drop", "you forgot omitted text"), ...turns(14), user("16", "you forgot the sixteenth"),
      { type: "context_edit", id: "change", parentId: null, timestamp: at, targetId: "edit", replacement: { content: "continue" } },
      { type: "context_edit", id: "omit", parentId: null, timestamp: at, targetId: "drop", replacement: null },
    ];
    expect(run(entries)).toEqual([]);
    expect(run(entries, 15)).toEqual([]);
  });

  it("does not log short windows, shared projects or unjoinable compactions", async () => {
    run([compact, ...turns(2)], 0, "test-project");
    run([compact, ...turns(3)]);
    for (const runId of [undefined, "short", "        "]) {
      run([compact, makeCompactionEntry("last", { details: { ...details, runId } }), ...turns(3)], 0, "test-project");
    }
    await Bun.sleep(50);
    expect(fs.existsSync(damageReportsFile())).toBe(false);
  });
});
