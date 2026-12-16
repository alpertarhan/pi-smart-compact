import { describe, expect, it } from "bun:test";
import { SessionManager, type SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import type { ToolCall } from "@earendil-works/pi-ai";
import { AGENT_MESH_TYPE } from "../../shared/src/constants.ts";
import { SecretScrubber } from "../../shared/src/domain/scrub.ts";
import { contextEvidence } from "../src/app/context-evidence.ts";
import { digest } from "../src/app/tool-artifacts.ts";
import {
  planContextRewind, planContextTrim, readContextReference, removableResearch, trimRoi,
} from "../src/app/context-operations.ts";
import { apply, big, checkpoint, contextHistory, resultEntryId } from "./context-history-fixture.ts";

/**
  * Context control over recorded history: a call whose arguments the session
  * file lost must not take status, search, read, plan or rewind down, and a
  * rewind must not file its own "queued" acknowledgment as evidence.
  */
const { assistant, call } = contextHistory("openai-completions");
/** Four later assistant turns keep a result older than the trim horizon. */
function recentTurns(session: SessionManager) {
  for (let i = 0; i < 4; i++) session.appendMessage(assistant([{ type: "text", text: "Recent turn " + i }]));
}
const trimTargets = (branch: Parameters<typeof planContextTrim>[0]) => planContextTrim(branch, undefined, { minSavingChars: 1 })
  .entries.flatMap(entry => entry.type === "context_edit" ? [entry.targetId] : []);
const scrubber = () => new SecretScrubber();

const lostArguments = [["null", null], ["missing", undefined]] as const;
const NEEDLE = "SCRATCH_NEEDLE_9182945";
const probe = () => NEEDLE + "\n" + "Detailed evidence is here.\n".repeat(60);

/** A rewind request's own result, as the tool words it. */
const ACKNOWLEDGMENT = "rewind queued for the completed tool batch. Stop research here. After the batch, continue the original task from the retained report. Files and processes are not reverted.";

describe.each(["smart_navigation", "smart_context", "smart_compact", "smart_recall", "read", "bash", "grep", "agent_mesh"])("a %s call recorded without arguments", (tool) => {
  it.each(lostArguments)("leaves rewind, status, search, read and trim working (%s)", async (_, lost) => {
    const s = SessionManager.inMemory();
    s.appendMessage({ role: "user", content: "Find the needle", timestamp: 1 });
    const old = call(s, "read", { path: "src/a.ts" }, big("a"));
    checkpoint(s, "cp");
    const damaged = call(s, tool, lost, "done");
    const probeCall = call(s, "read", { path: "probe.txt" }, probe());
    const probeId = resultEntryId(s, probeCall);
    recentTurns(s);

    // An unclassifiable call is never research: its whole group stays, the healthy outputs still go.
    const removable = removableResearch(s.getBranch());
    expect(removable.has(resultEntryId(s, damaged))).toBe(false);
    expect(removable.has(probeId)).toBe(true);
    expect(trimTargets(s.getBranch())).toEqual([resultEntryId(s, old)]);
    const plan = planContextRewind(s.getBranch(), s.getSessionId(), "cp", "The probe holds the needle.");
    const afterCheckpoint = new Set(s.getBranch().slice(s.getBranch().findIndex(entry => entry.type === "custom") + 1).map(entry => entry.id));
    expect(plan.entries.flatMap(entry => entry.type === "context_edit" ? [entry.targetId] : [])).toEqual([...removable].filter(id => afterCheckpoint.has(id)));
    apply(s, plan.entries);

    const branch = s.getBranch();
    const evidence = contextEvidence(branch, s.getSessionId(), scrubber());
    expect(evidence.list.map(source => [source.id, source.source])).toEqual([[probeId, "probe.txt"]]);
    expect((await evidence.search(NEEDLE, 0, 5)).matches.map(match => match.id)).toEqual([probeId]);
    expect(await evidence.read(probeId)).toBe(probe());
    expect(trimRoi(branch, s.getSessionId()).archivedOutputs).toBe(1);
  });
});

describe("evidence over damaged history", () => {
  it.each(lostArguments)("lists an archived output under its tool name once its call's arguments are %s, and still reads it", async (_, lost) => {
    const s = SessionManager.inMemory();
    s.appendMessage({ role: "user", content: "Find a", timestamp: 1 });
    const a = call(s, "read", { path: "src/a.ts" }, big("a"));
    const aId = resultEntryId(s, a);
    recentTurns(s);
    apply(s, planContextTrim(s.getBranch(), undefined, { minSavingChars: 1 }).entries);
    expect(contextEvidence(s.getBranch(), s.getSessionId(), scrubber()).list.map(source => source.source)).toEqual(["src/a.ts"]);

    // The recorded type is an object; a damaged file can still lose it after the archive was made.
    const entry = s.getBranch().find(item => item.type === "message" && item.message.role === "assistant");
    if (entry?.type !== "message" || entry.message.role !== "assistant") throw new Error("no assistant entry");
    (entry.message.content[0] as { arguments: unknown }).arguments = lost;

    const evidence = contextEvidence(s.getBranch(), s.getSessionId(), scrubber());
    expect(evidence.list.map(source => [source.id, source.tool, source.source])).toEqual([[aId, "read", "read"]]);
    expect((await evidence.search("a output", 0, 5)).matches.map(match => match.id)).toEqual([aId]);
    expect(await evidence.read(aId)).toBe(big("a"));
  });

  it.each(lostArguments)("never counts an agent_mesh reply with %s arguments as answering a delivery", (_, lost) => {
    const delivered = (reply: ToolCall["arguments"] | null | undefined) => {
      const s = SessionManager.inMemory();
      s.appendMessage({ role: "user", content: "Answer the peer", timestamp: 1 });
      const deliveryId = s.appendCustomMessageEntry(AGENT_MESH_TYPE, "agm message m1 from peer-a:\n  " + "Staging detail ".repeat(200), true,
        { id: "m1", from_name: "peer-a", text: "Staging detail" });
      call(s, "agent_mesh", reply, "queued");
      recentTurns(s);
      return { branch: s.getBranch(), deliveryId };
    };
    const verified = delivered({ action: "reply", reply_to: "m1" });
    expect(trimTargets(verified.branch)).toContain(verified.deliveryId);
    // A reply whose target was lost proves nothing, so its delivery stays whole like an unanswered one.
    expect(trimTargets(delivered(lost).branch)).toEqual([]);
  });
});

/** A checkpoint, one read holding the needle, then the given calls before the rewind request. */
function researched(calls: Array<{ name: string; args: ToolCall["arguments"]; text: string }>) {
  const s = SessionManager.inMemory();
  s.appendMessage({ role: "user", content: "Find the needle", timestamp: 1 });
  checkpoint(s, "cp");
  const probeId = resultEntryId(s, call(s, "read", { path: "probe.txt" }, probe()));
  const ids = calls.map(item => resultEntryId(s, call(s, item.name, item.args, item.text)));
  const rewindId = resultEntryId(s, call(s, "smart_context", { action: "rewind", report: "Keep the probe." }, ACKNOWLEDGMENT));
  return { s, probeId, ids, rewindId };
}
const rewindRecord = (entries: SessionBoundaryDraft[]) => entries.find(entry => entry.type === "custom") as unknown as { data: { references: string[]; archives: unknown[] } };

describe("a rewind's own acknowledgment", () => {
  it("is removed with its tool group but kept out of the evidence archive, list and count", async () => {
    const { s, probeId, rewindId } = researched([]);
    const plan = planContextRewind(s.getBranch(), s.getSessionId(), "cp", "Keep the probe.");
    expect(plan.removed).toBe(4); // the read pair and the rewind request pair
    expect(plan.entries.flatMap(entry => entry.type === "context_edit" ? [entry.targetId] : [])).toContain(rewindId);
    expect(rewindRecord(plan.entries).data.references).not.toContain(rewindId);

    apply(s, plan.entries);
    const branch = s.getBranch();
    const evidence = contextEvidence(branch, s.getSessionId(), scrubber());
    expect(evidence.list.map(source => source.id)).toEqual([probeId]);
    expect((await evidence.search(NEEDLE, 0, 5)).matches.map(match => match.id)).toEqual([probeId]);
    expect(trimRoi(branch, s.getSessionId()).archivedOutputs).toBe(1);
    expect(() => readContextReference(branch, s.getSessionId(), rewindId)).toThrow("No archived reference");
    expect(readContextReference(branch, s.getSessionId(), probeId)).toBe(probe());
  });

  it("is told apart by its call, so a look-alike result of another action stays evidence", async () => {
    const { s, probeId, ids } = researched([{ name: "smart_context", args: { action: "status" }, text: ACKNOWLEDGMENT }]);
    const plan = planContextRewind(s.getBranch(), s.getSessionId(), "cp", "Keep the probe.");
    expect(rewindRecord(plan.entries).data.references).toEqual([probeId, ...ids]);
    apply(s, plan.entries);
    const evidence = contextEvidence(s.getBranch(), s.getSessionId(), scrubber());
    expect(evidence.list.map(source => source.id).sort()).toEqual([...ids, probeId].sort());
    for (const id of ids) expect(await evidence.read(id)).toBe(ACKNOWLEDGMENT);
  });

  it("does not hide an earlier result if the provider reused a call ID", () => {
    const { s, probeId } = researched([]);
    for (const entry of s.getBranch()) {
      if (entry.type !== "message") continue;
      if (entry.message.role === "toolResult") entry.message.toolCallId = "reused";
      if (entry.message.role === "assistant") {
        for (const block of entry.message.content) if (block.type === "toolCall") block.id = "reused";
      }
    }
    const plan = planContextRewind(s.getBranch(), s.getSessionId(), "cp", "Keep the probe.");
    expect(rewindRecord(plan.entries).data.references).toEqual([probeId]);
  });

  it("stays readable where an earlier rewind record already lists it", async () => {
    const { s, probeId, rewindId } = researched([]);
    const plan = planContextRewind(s.getBranch(), s.getSessionId(), "cp", "Keep the probe.");
    // What the previous version wrote: the acknowledgment among the archived outputs.
    const earlier = { ...rewindRecord(plan.entries).data, references: [...rewindRecord(plan.entries).data.references, rewindId],
      archives: [...rewindRecord(plan.entries).data.archives, { id: rewindId, sha256: digest(ACKNOWLEDGMENT), chars: ACKNOWLEDGMENT.length }] };
    apply(s, plan.entries.map(entry => entry.type === "custom" ? { ...entry, data: earlier } : entry));
    const evidence = contextEvidence(s.getBranch(), s.getSessionId(), scrubber());
    expect(evidence.list.map(source => source.id).sort()).toEqual([probeId, rewindId].sort());
    expect(await evidence.read(rewindId)).toBe(ACKNOWLEDGMENT);
  });
});
