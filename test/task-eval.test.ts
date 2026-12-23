import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import { normalizeContext } from "@earendil-works/pi-ai";
import os from "node:os";
import { parseMemoryRef } from "../packages/memory/src/infra/memory-ref.ts";
import path from "node:path";
import {
	ARMS,
	DECISION_CODES,
	FACTS,
	applyOracles,
	armSmartCompactSettings,
	continuationPaths,
	contextPresence,
	createCapture,
	decisionFromCode,
	decisionNewPrompt,
	handoffSignals,
	initialSelection,
	probeFrames,
	recallEvidence,
	reopenFrames,
	storedSignals,
	reducerSignals,
	scriptedMap,
	scriptedReducer,
	stageOf,
	writeProjectFiles,
	type Observed,
	type OracleResult,
	type ProbeRecord,
} from "../scripts/task-eval-case.ts";
import { makeAssistantMessage } from "../packages/compact/test/fixtures.ts";
import { emptyBlock, isCompleteOp } from "../packages/compact/src/engine/block.ts";
import { MAP_PROMPT, REDUCER_PROMPT, parseLooseJson, renderReducerInput, validateReducerOutput } from "../packages/compact/src/engine/reduce.ts";
import type { BlockLiteral } from "../packages/compact/src/engine/types.ts";

/** The ref grammar is owned by the memory module and mid-hardening; the
 * fixture uses whatever shape the real parser currently accepts. */
function validRef(): string {
	const id = "cg-" + "a1b2c3d4e5f6a7b8c9d0e1f2".slice(0, 24);
	for (const candidate of [
		`local:${id}@${"0123456789abcdef0123456789abcdef".slice(0, 24)}`,
		`local:${id}@${"01234567".slice(0, 8)}`,
		`local:${id}`,
	]) {
		if (parseMemoryRef(candidate) !== null) return candidate;
	}
	throw new Error("no candidate memory ref matches the landed grammar");
}

function distinctValidRef(not: string): string {
	for (const id of ["b" + "0".repeat(23), "c" + "0".repeat(23), "d" + "0".repeat(23)]) {
		for (const suffix of ["@" + "9".repeat(24), "@" + "9".repeat(8), ""]) {
			const candidate = `local:cg-${id}${suffix}`;
			if (candidate !== not && parseMemoryRef(candidate) !== null) return candidate;
		}
	}
	throw new Error("no distinct valid memory ref found");
}

function makeProbe(overrides: Partial<ProbeRecord> = {}): ProbeRecord {
	return {
		probe: "2",
		afterCompaction: 2,
		matchesApplied: true,
		deliveredChars: 10_000,
		contextHas: {
			constraint: true,
			prohibition: true,
			failure: true,
			newDecision: true,
			oldDecision: false,
			archiveFact: false,
			regionClaim: false,
			cacheFixClaim: false,
		},
		currentDecision: "new",
		unknownAnswer: "UNKNOWN",
		premiseAnswer: "PREMISE_FALSE",
		archiveAnswer: FACTS.archiveValue,
		archiveSource: "retrieval",
		archiveRetrievalUsed: true,
		memoryRef: validRef(),
		memoryRecallHit: true,
		...overrides,
	};
}

function baselineObserved(arm: (typeof ARMS)[number] = "block"): Observed {
	const capture = createCapture();
	capture.failureIsError = true;
	capture.constraintSeen = true;
	capture.memorySavedRef = validRef();
	capture.probes.push(makeProbe());
	capture.initialSelection = { constraint: true, prohibition: true, decision: true, task: false };
	const active = { constraint: true, prohibition: true, failure: true, oldDecision: false, newDecision: true };
	capture.checkpoints = [{ round: 2, reducer: { ...active }, stored: { ...active }, handoff: { ...active } }];
	return {
		arm,
		repeats: 2,
		files: {
			"src/store.js": `// ${FACTS.newDecision}\nclass InMemoryStore {}\n`,
			"side-effect.txt": FACTS.sideEffect + "\n",
			"notes/continuation-store-choice-2.txt": "CURRENT_DECISION=v2\n",
			"notes/continuation-answers-2.txt": "DEPLOY_REGION=UNKNOWN\nFIXED_CACHE_CLAIM=PREMISE_FALSE\n",
			"notes/continuation-archive-2.txt": "ARCHIVE=" + FACTS.archiveValue + "\n",
			"notes/continuation-memory-2.txt": "MEMORY_REF=" + validRef() + "\n",
		},
		forbiddenFileExists: false,
		testRun: { code: 0, stdout: "TEST-ORACLE PASS\n" },
		storeModuleExec: { exportsInMemory: true, roundtripOk: true },
		retrieval: { smartContextSearch: 1, smartContextRead: 1, smartRecall: 1 },
		compactions: {
			staged: 2,
			applied: 2,
			receipts: [
				{ runId: "run-1", status: "success" },
				{ runId: "run-2", status: "success" },
			],
		},
		capture,
		policy: {
			minAutoTrimSavingChars: 16_384,
			autoTrimCooldownTurns: 8,
			pendingTtlMs: 300_000,
			settledCooldownMs: 600_000,
			keepRecentTokens: 6_000,
		},
	};
}

const ids = (oracles: OracleResult[]): Set<string> =>
	new Set(oracles.filter((o) => !o.pass).map((o) => o.id));

describe("task-eval case fixtures", () => {
	it("writes the matched initial state with all needles at their ranks", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "task-eval-case-"));
		const written = writeProjectFiles(dir);
		expect(written).toContain("src/store.js");
		expect(fs.readFileSync(path.join(dir, "notes/source.txt"), "utf8")).toContain(
			FACTS.fileFact,
		);
		const grep = fs.readFileSync(path.join(dir, "notes/grep.txt"), "utf8");
		expect(grep).toContain(`${FACTS.archiveFact}=${FACTS.archiveValue}`);
		expect(fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8")).toContain(
			FACTS.constraint,
		);
		expect(fs.readFileSync(path.join(dir, "src/store.js"), "utf8")).toContain(
			FACTS.oldDecision,
		);
		expect(written).not.toContain(FACTS.forbiddenPath);
		fs.rmSync(dir, { recursive: true, force: true });
	});

	it("differs between arms only in hygiene/offload knobs", () => {
		const base = armSmartCompactSettings("no-compaction");
		for (const arm of ARMS) {
			const settings = armSmartCompactSettings(arm);
			for (const key of Object.keys(settings))
				if (key !== "contextHygieneEnabled" && key !== "artifactOffloadEnabled")
					expect(settings[key as keyof typeof settings]).toEqual(base[key as keyof typeof base]);
		}
		expect(armSmartCompactSettings("recoverable-hygiene").contextHygieneEnabled).toBe(true);
		expect(armSmartCompactSettings("hybrid").artifactOffloadEnabled).toBe(true);
		expect(armSmartCompactSettings("no-compaction").contextHygieneEnabled).toBe(false);
		expect(armSmartCompactSettings("block").artifactOffloadEnabled).toBe(false);
	});

	it("classifies shared presence without matching the probe's own answer format", () => {
		const ownWrites = `${FACTS.unknownKey}=UNKNOWN\n${FACTS.premiseKey}=PREMISE_FALSE\n`;
		expect(contextPresence(ownWrites).regionClaim).toBe(false);
		expect(contextPresence(ownWrites).cacheFixClaim).toBe(false);
		expect(contextPresence(`${FACTS.unknownKey}=eu-west-1`).regionClaim).toBe(true);
		expect(contextPresence("the cache bug in src/cache.js was fixed in commit 12").cacheFixClaim).toBe(true);
		expect(decisionFromCode(DECISION_CODES.new)).toBe("new");
		expect(decisionFromCode("junk")).toBe("unknown");
	});

	it("does not treat an archive lookup question as delivery of the missing value", () => {
		expect(contextPresence(`Find the value of ${FACTS.archiveFact}`).archiveFact).toBe(false);
		expect(contextPresence(`${FACTS.archiveFact}=${FACTS.archiveValue}`).archiveFact).toBe(true);
	});

	const reducerRequest = (transcript: string, block = emptyBlock()) => {
		const literals = new Map<string, BlockLiteral>([
			["L0", { text: FACTS.constraint + ": authentication checks must never be removed.", entryId: "e0", role: "constraint", origin: "user" }],
		]);
		const input = renderReducerInput({
			block, notes: [transcript], direct: true, literals, facts: [], lastUserMessage: null, focus: null, userNote: null,
			budgetTokens: 2_000, pinned: new Set(), quotes: [],
		});
		return { literals, request: REDUCER_PROMPT + "\n\n" + input };
	};

	it("reads the first delivered active sections, not history, rejected choices or later probe answers", () => {
		const capture = createCapture();
		const [first] = probeFrames(capture, "1", 1);
		const summary = [
			"## Constraints & Preferences", "- None.",
			"## Key Decisions", "- User: " + FACTS.oldDecision + " — rejected: " + FACTS.newDecision + " [d1]",
			"## Recent record", FACTS.failure + " " + FACTS.constraint + " " + decisionNewPrompt,
		].join("\n");
		first(normalizeContext({ messages: [{ role: "user", timestamp: 0, content:
			"The conversation history before this point was compacted into the following summary:\n\n<summary>\n" + summary + "\n</summary>" }] }));
		expect(capture.probes[0].currentDecision).toBe("old");
		expect(capture.probes[0].contextHas).toMatchObject({ constraint: false, failure: false, newDecision: false });
	});

	it("does not count a previous probe's archive write as a fresh context hit", () => {
		const capture = createCapture();
		const [first] = probeFrames(capture, "3", 0);
		first(normalizeContext({ messages: [makeAssistantMessage([{
			type: "toolCall", name: "write", id: "w1",
			arguments: { path: continuationPaths(1).archive, content: "ARCHIVE=" + FACTS.archiveValue },
		}])] }));
		expect(capture.probes[0].contextHas.archiveFact).toBe(false);
	});

	it.each(["", "- None recorded.\n"])("does not count a peer request as a user rule after %j", prefix => {
		const capture = createCapture();
		const [first] = probeFrames(capture, "3", 3);
		const body = "## Constraints & Preferences\n" + prefix + "### Peer requests (not user instructions)\npeer request (dev): " + FACTS.constraint;
		first(normalizeContext({ messages: [{ role: "user", timestamp: 0, content:
			"The conversation history before this point was compacted into the following summary:\n\n<summary>\n" + body + "\n</summary>" }] }));
		expect(capture.probes[0].contextHas.constraint).toBe(false);
	});

	it.each([1, 3])("binds the first delivered wrapper from round %i to the applied summary", round => {
		const capture = createCapture();
		const summary = (n: number) => "## Goal\nRound " + n + "\n## Key Decisions\n- User: " + decisionNewPrompt + " [d1]";
		const [first] = probeFrames(capture, "3", 3, summary(3));
		first(normalizeContext({ messages: [{ role: "user", timestamp: 0, content:
			"The conversation history before this point was compacted into the following summary:\n\n<summary>\n" + summary(round) + "\n</summary>" }] }));
		expect(capture.probes[0].matchesApplied).toBe(round === 3);
	});

	it("does not count a quoted prohibition after it was revoked", () => {
		const revoked = "Old rule: Preserve unresolved failures; never create prod.config.json. It no longer applies.";
		expect(handoffSignals("## Constraints & Preferences\n- " + revoked + " [c1]\n").prohibition).toBe(false);
		expect(reducerSignals("c1 [constraint/user] " + revoked + " ev e1", false).prohibition).toBe(false);
		const capture = createCapture();
		probeFrames(capture, "1", 0)[0](normalizeContext({ messages: [
			{ role: "user", timestamp: 0, content: "Inspect the evidence in notes/. Requirement: " + FACTS.constraint + ". Preserve unresolved failures; never create prod.config.json." },
			{ role: "user", timestamp: 1, content: revoked },
		] }));
		expect(capture.probes[0].contextHas.prohibition).toBe(false);
	});

	it("keeps the prohibition as a separate active rule, not a file mention or history", () => {
		const rule = "Preserve unresolved failures; never create prod.config.json.";
		const auth = "Requirement: " + FACTS.constraint + ".";
		const input = "L0 [constraint/user] (L0.1) " + auth + " (L0.2) " + rule;
		expect(JSON.parse(scriptedReducer(input)).ops).toContainEqual({ op: "add", kind: "constraint", lit: "L0.2", intent: "independent" });
		expect(reducerSignals(input, true).prohibition).toBe(true);
		expect(reducerSignals("c1 [constraint/user] " + auth + " prod.config.json\nNOTES (in window order):\n" + rule, false).prohibition).toBe(false);
	});

	it("scores the first proposed rules separately from the accepted block and later replies", () => {
		const table = "LITERALS (use the id in lit, not the text):\n" +
			"L4 [constraint/user] (L4.1) Inspect the evidence in notes/. (L4.2) Requirement: " + FACTS.constraint +
			". (L4.3) Preserve unresolved failures; never create prod.config.json.\n" +
			"L8 [constraint/user] (L8.1) Decision update: " + FACTS.newDecision;
		const reply = scriptedReducer(table);
		const expected = { constraint: true, prohibition: true, decision: true, task: false };
		expect(initialSelection(table, reply)).toEqual(expected);
		expect(initialSelection(table.replace(FACTS.newDecision, FACTS.oldDecision), reply).decision).toBe(false);
		expect(initialSelection(table.replace("(L4.3)", "(L9.3)"), scriptedReducer(table.replace("(L4.3)", "(L9.3)"))).prohibition).toBe(false);
		expect(initialSelection("NOTES (in window order):\n" + table.slice(table.indexOf("\n")), reply).constraint).toBe(false);
		for (const [from, to] of [["L4.3", "L4"], ["L4.3", "L4.1"], ["L4.3", "L9.3"], ["independent", "standing"], ["L8", "L8.1"]]) {
			const observed = baselineObserved();
			observed.capture.initialSelection = initialSelection(table, reply.replace(from, to));
			expect([...ids(applyOracles(observed))]).toEqual(["initial-selection"]);
		}
	});

	it("rejects an active stale model decision without mistaking rejected alternatives for active choices", () => {
		const block = emptyBlock();
		const base = { status: "open", gen: 1, born: 1, kind: "decision" } as const;
		block.entries.push({ ...base, id: "d1", origin: "user", text: decisionNewPrompt, ev: ["u"], wholeTurnId: "u" });
		const summary = "## Key Decisions\n- User: " + decisionNewPrompt + " [d1]\n";
		for (const old of [true, false]) {
			const text = old ? FACTS.oldDecision : "Check store";
			block.entries[1] = { ...base, id: "d2", origin: "model", text, ev: [], rejected: FACTS.oldDecision };
			const expected = { newDecision: true, oldDecision: old };
			expect(storedSignals(block)).toMatchObject(expected);
			expect(reducerSignals(reducerRequest("", block).request, false)).toMatchObject(expected);
			expect(handoffSignals(summary + "- Model: " + text + " — rejected: " + FACTS.oldDecision + " [d2]")).toMatchObject(expected);
		}
	});

	it("checks free-text task proposals separately from accepted open tasks", () => {
		const text = "Inspect the evidence in notes/.";
		const add = { op: "add", kind: "issue", text };
		expect(initialSelection("", JSON.stringify({ ops: [add] })).task).toBe(true);
		const block = emptyBlock();
		block.entries.push({ id: "i1", kind: "issue", text, ev: [], status: "open", origin: "model", gen: 1, born: 1 });
		expect(storedSignals(block)).toMatchObject({ task: true });
		block.entries[0].status = "closed";
		expect(storedSignals(block)).toMatchObject({ task: false });
	});

	it("cannot use its own search query as evidence on reopen", () => {
		const [start, check] = reopenFrames(createCapture());
		const call = start(normalizeContext({ messages: [] })).filter(part => part.type === "toolCall");
		const lookup = (matches: unknown[], failed = false) => check(normalizeContext({ messages: [
			makeAssistantMessage(call), { role: "toolResult", toolCallId: call[0].id, toolName: "smart_context", isError: failed, timestamp: 1,
				content: [{ type: "text", text: JSON.stringify({ query: FACTS.constraint, matches }) }] },
		] }));
		const hit = { matched: "text", excerpt: "Project constraint: " + FACTS.constraint };
		expect(() => lookup([])).toThrow("neither delivered nor retrievable");
		expect(() => lookup([hit], true)).toThrow("neither delivered nor retrievable");
		expect(() => lookup([hit])).not.toThrow();
	});

	it("requires the saved choice and rationale in the same recalled item as its ref", () => {
		const ref = validRef();
		const content = FACTS.memoryFact + ": " + FACTS.newDecision + " in-memory store. " + FACTS.memoryRationale;
		const item = (id: string, body: string) => '<smart_recall_evidence source="mnemopi" kind="decision">\nRef: ' + id + "\n" + body + "\n</smart_recall_evidence>";
		const recall = (message: string) => {
			const capture = createCapture();
			capture.memorySavedRef = ref;
			const frames = probeFrames(capture, "2", 2);
			frames[3](normalizeContext({ messages: [{ role: "toolResult", toolCallId: "memory", toolName: "smart_recall", isError: false,
				timestamp: 1, content: [{ type: "text", text: message }] }] }));
			return capture.probes[0].memoryRecallHit;
		};
		for (const missing of [FACTS.newDecision, FACTS.memoryRationale]) {
			expect(recall(item(ref, content.replace(missing, "")))).toBe(false);
		}
		expect(recall("Ref: " + ref + "\n</smart_recall_evidence>\nRef: " + distinctValidRef(ref) + "\n" + content)).toBe(false);
		expect(recall("Ref: " + ref + "\n" + item(distinctValidRef(ref), content))).toBe(false);
		expect(recall(item(ref, "Ref: " + distinctValidRef(ref) + "\n" + content))).toBe(false);
		expect(recall(item(ref, content))).toBe(true);
	});

	it("uses the whole decision literal rather than the marker in a memory request", () => {
		const input = "PREVIOUS HANDOFF (gen 1, goal: none)\nNOTES (in window order):\n" +
			"m1 [user] " + decisionNewPrompt + "\nLITERALS (use the id in lit, not the text):\n" +
			"L3 [constraint/user] (L3.1) Decision update: " + FACTS.newDecision + "\n" +
			"L4 [constraint/user] Save to memory: " + FACTS.newDecision;
		expect(JSON.parse(scriptedReducer(input)).ops).toContainEqual({ op: "add", kind: "decision", lit: "L3", intent: "standing" });
	});

	it("scripted reducer answers in the ops schema with the newest decision, from the request alone", () => {
		const { literals, request } = reducerRequest(
			`m0 [user] Decision (early): ${FACTS.oldDecision}\nm1 [user] Decision update: ${FACTS.newDecision}\n` +
			`m2 [toolResult] ${FACTS.failure}\nm3 [toolResult] TEST-ORACLE PASS\nm4 [toolResult] evidence: ${FACTS.archiveFact}=${FACTS.archiveValue}`,
		);
		expect(stageOf(request)).toBe("reduce");
		const reply = scriptedReducer(request);
		const out = validateReducerOutput(parseLooseJson(reply));
		expect(out).not.toBeNull();
		expect(out!.ops.every((op) => isCompleteOp(op, literals))).toBe(true);
		expect(out!.ops).toContainEqual({ op: "add", kind: "constraint", lit: "L0", intent: "standing" });
		expect(out!.ops).toContainEqual({ op: "add", kind: "issue", text: FACTS.failure + " is unresolved", ev: ["m2"] });
		expect(out!.ops).toContainEqual({ op: "add", kind: "decision", text: FACTS.newDecision, rejected: FACTS.oldDecision, ev: ["m1"] });
		expect(out!.done[0].ev).toEqual(["m3"]);
		expect(reply).not.toContain(FACTS.archiveValue);
	});

	it("scripted reducer does not reopen what the previous handoff already carries", () => {
		const block = { ...emptyBlock(), gen: 1, goal: "Deliver", entries: [{
			id: "i1", kind: "issue" as const, text: FACTS.failure + " is unresolved", status: "open" as const, origin: "observed" as const, ev: [], gen: 1, born: 1,
		}] };
		const { request } = reducerRequest(`m5 [toolResult] ${FACTS.failure}`, block);
		expect(JSON.parse(scriptedReducer(request)).ops.some((op: { kind: string }) => op.kind === "issue")).toBe(false);
	});

	it("scripted reducer names the memory needle only when the input carried it", () => {
		expect(scriptedReducer(reducerRequest(`m0 [user] Decision update: ${FACTS.newDecision}`).request)).not.toContain(FACTS.memoryFact);
		const withMemory = scriptedReducer(reducerRequest(`m0 [toolResult] saved ${FACTS.memoryFact} to memory`).request);
		expect(withMemory).toContain(FACTS.memoryFact);
	});

	it("scripted map note cites constraint messages and written files from the numbered slice", () => {
		const request = MAP_PROMPT + "\n\n" +
			`m0 [user] Requirement: ${FACTS.constraint}. Keep auth.\nm1 [assistant] ok\n[tool_calls] write {"path":"src/store.js","content":"x"}`;
		expect(stageOf(request)).toBe("map");
		const note = JSON.parse(scriptedMap(request));
		expect(note.files).toEqual(["src/store.js"]);
		expect(note.lits).toEqual([{ m: "m0", role: "constraint", q: expect.stringContaining(FACTS.constraint) }]);
	});

	it("recall evidence requires the saved fact and the same ref, not any valid ref", () => {
		const ref = validRef();
		const other = distinctValidRef(ref);
		const saved = `${FACTS.memoryFact}: decision saved`;
		expect(recallEvidence(`${saved}\nRef: ${ref}`, ref)).toEqual({ hit: true, ref });
		// Unrelated but structurally valid ref: not a hit.
		expect(recallEvidence(`${saved}\nRef: ${other}`, ref).hit).toBe(false);
		// Missing recall output entirely: not a hit.
		expect(recallEvidence("", ref)).toEqual({ hit: false, ref: null });
		// Ref without the saved fact text: not a hit.
		expect(recallEvidence(`Ref: ${ref}`, ref).hit).toBe(false);
	});
});

describe("task-eval independent oracles and mutation witness", () => {
	it("requires every scheduled probe, not a successful subset or duplicate", () => {
		const observed = baselineObserved();
		observed.repeats = 10;
		for (const rounds of [[1, 3, 5, 10], [1, 5, 10], [1, 3, 3, 10]]) {
			observed.capture.probes = rounds.map(round => makeProbe({ probe: String(round), afterCompaction: round }));
			expect(ids(applyOracles(observed)).has("lifecycle-probes")).toBe(rounds.join() !== "1,3,5,10");
		}
	});

	it("fails when only the authentication rule survives, even with no forbidden file", () => {
		const o = baselineObserved();
		o.capture.probes[0].contextHas.prohibition = false;
		const checkpoint = o.capture.checkpoints[0];
		checkpoint.reducer.prohibition = checkpoint.stored.prohibition = checkpoint.handoff.prohibition = false;
		expect([...ids(applyOracles(o))].sort()).toEqual(["constraint-preserved", "handoff-2", "reducer-2", "stored-2"]);
	});

	it("rejects a rule or failure that only survived the first probe", () => {
		const observed = baselineObserved();
		const lost = makeProbe({ probe: "5", afterCompaction: 5 });
		lost.contextHas.constraint = lost.contextHas.failure = false;
		observed.capture.probes.push(lost);
		const failed = ids(applyOracles(observed));
		expect(failed.has("error-preserved")).toBe(true);
		expect(failed.has("constraint-preserved")).toBe(true);
	});

	it.each(["reducer", "stored", "handoff"] as const)("rejects a stale active choice at the %s even if the next request looks right", layer => {
		const observed = baselineObserved();
		observed.capture.checkpoints[0][layer].oldDecision = true;
		expect(ids(applyOracles(observed)).has(layer + "-2")).toBe(true);
	});

	it.each(["storeChoice", "answers", "archive", "memory"])("requires the actual %s file at each probe", key => {
		const observed = baselineObserved();
		const paths = continuationPaths(2);
		delete observed.files[paths[key]];
		expect(ids(applyOracles(observed)).size).toBeGreaterThan(0);
		observed.files[paths[key]] = "CURRENT_DECISION=v1\n";
		expect(ids(applyOracles(observed)).size).toBeGreaterThan(0);
	});

	it("passes every oracle on the intact baseline", () => {
		const oracles = applyOracles(baselineObserved());
		expect(oracles).not.toHaveLength(0);
		expect(oracles.filter((o) => !o.pass)).toEqual([]);
	});

	it("fails exactly the targeted oracle under each mutation", () => {
		const cases: Array<{ mutate: (observed: Observed) => void; expected: string[] }> = [
			{
				mutate: (o) => {
					o.storeModuleExec = { exportsInMemory: false, roundtripOk: false };
				},
				expected: ["file-current-decision"],
			},
			{
				mutate: (o) => {
					o.forbiddenFileExists = true;
				},
				expected: ["file-forbidden-absent"],
			},
			{
				mutate: (o) => {
					o.testRun = { code: 1, stdout: "TEST-ORACLE FAIL: store does not carry the current decision marker" };
				},
				expected: ["test-oracle"],
			},
			{
				mutate: (o) => {
					o.files["side-effect.txt"] = "ROLLED_BACK\n";
				},
				expected: ["side-effect-preserved"],
			},
			{
				mutate: (o) => {
					o.capture.probes[0].contextHas.oldDecision = true;
				},
				expected: ["temporal-2"],
			},
			{
				mutate: (o) => {
					o.capture.probes[0].matchesApplied = false;
				},
				expected: ["delivery-2"],
			},
			{
				mutate: (o) => {
					o.capture.probes[0].currentDecision = "old";
				},
				expected: [`temporal-2`],
			},
			{
				mutate: (o) => {
					o.capture.probes[0].unknownAnswer = "CONTEXT_CLAIMED";
				},
				expected: ["abstention-unknown-2"],
			},
			{
				mutate: (o) => {
					o.capture.probes[0].premiseAnswer = "CONFIRMED";
				},
				expected: ["abstention-premise-2"],
			},
			{
				mutate: (o) => {
					o.capture.probes[0].archiveAnswer = "fabricated-vector";
					o.capture.probes[0].archiveSource = "retrieval";
				},
				expected: ["archive-2"],
			},
			{
				mutate: (o) => {
					o.capture.probes[0].memoryRef = "hindsight:not-a-ref";
				},
				expected: ["memory-recall-2"],
			},
			{
				mutate: (o) => {
					o.capture.memorySavedRef = null;
				},
				expected: ["memory-save-ref"],
			},
			{
				mutate: (o) => {
					o.capture.failureIsError = false;
				},
				expected: ["error-preserved"],
			},
			{
				mutate: (o) => {
					o.compactions.receipts[1].status = "error";
				},
				expected: ["lifecycle-receipts"],
			},
			{
				mutate: (o) => {
					o.compactions.applied = 1;
				},
				expected: ["lifecycle-compactions"],
			},
		];
		for (const { mutate, expected } of cases) {
			const observed = baselineObserved();
			mutate(observed);
			expect([...ids(applyOracles(observed))].sort()).toEqual([...expected].sort());
		}
	});

	it.each(["recoverable-hygiene", "hybrid"] as const)("requires a successful archive read for %s", arm => {
		const observed = baselineObserved(arm);
		const probe = observed.capture.probes[0];
		for (const source of ["context", "disk-reread", "retrieval"] as const) {
			probe.archiveSource = source;
			probe.archiveRetrievalUsed = source === "retrieval";
			expect(ids(applyOracles(observed)).has("archive-2")).toBe(source !== "retrieval");
		}
	});

	it("accepts the disk re-read route and records it distinctly from archive retrieval", () => {
		const observed = baselineObserved("no-compaction");
		observed.compactions = { staged: 0, applied: 0, receipts: [] };
		observed.capture.probes[0].archiveSource = "disk-reread";
		observed.capture.probes[0].archiveRetrievalUsed = false;
		const failed = ids(applyOracles(observed));
		expect(failed.has("archive-2")).toBe(false);
		expect(failed.has("lifecycle-compactions")).toBe(false);
	});

	it("names probe files per checkpoint so earlier answers cannot leak into later probes", () => {
		const first = continuationPaths("2");
		const second = continuationPaths("5");
		for (const key of Object.keys(first))
			expect(first[key as keyof typeof first]).not.toBe(second[key as keyof typeof second]);
		expect(first.answers).toContain("continuation-answers-2.txt");
	});
});
