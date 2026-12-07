import { describe, expect, it } from "bun:test";
import fs from "node:fs";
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
	recallEvidence,
	scriptedSummary,
	writeProjectFiles,
	type Observed,
	type OracleResult,
	type ProbeRecord,
} from "../scripts/task-eval-case.ts";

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
		deliveredChars: 10_000,
		contextHas: {
			constraint: true,
			failure: true,
			newDecision: true,
			oldDecision: true,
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

function baselineObserved(arm: (typeof ARMS)[number] = "eesv"): Observed {
	const capture = createCapture();
	capture.failureIsError = true;
	capture.constraintSeen = true;
	capture.memorySavedRef = validRef();
	capture.probes.push(makeProbe());
	return {
		arm,
		repeats: 2,
		files: {
			"src/store.js": `// ${FACTS.newDecision}\nclass InMemoryStore {}\n`,
			"side-effect.txt": FACTS.sideEffect + "\n",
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
		memoryToolAvailable: true,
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
		expect(armSmartCompactSettings("eesv").artifactOffloadEnabled).toBe(false);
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

	it("scripted summary keeps the newest decision and never the archive body", () => {
		const capture = createCapture();
		capture.writtenPaths.push("src/store.js", "side-effect.txt", "notes/continuation-answers-2.txt");
		const summary = scriptedSummary(
			`Decision (early): ${FACTS.oldDecision}\nDecision update: ${FACTS.newDecision}\n` +
			`${FACTS.constraint}\n${FACTS.failure}\nevidence: ${FACTS.archiveFact}=${FACTS.archiveValue}`,
			capture,
		);
		expect(summary).toContain(`${FACTS.newDecision} (supersedes ${FACTS.oldDecision})`);
		expect(summary).toContain(FACTS.constraint);
		expect(summary).toContain(FACTS.failure);
		expect(summary).not.toContain(FACTS.archiveValue);
		expect(summary).toContain("- src/store.js");
		expect(summary).toContain("notes/continuation-answers-2.txt");
	});

	it("summary omits the memory needle when the input never carried it", () => {
		const summary = scriptedSummary(
			`Decision update: ${FACTS.newDecision}\n${FACTS.constraint}\n${FACTS.failure}`,
			createCapture(),
		);
		expect(summary).not.toContain(FACTS.memoryFact);
		const withMemory = scriptedSummary(
			`Decision update: ${FACTS.newDecision}\nsaved ${FACTS.memoryFact} to memory\n`,
			createCapture(),
		);
		expect(withMemory).toContain(FACTS.memoryFact);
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

	it("accepts the disk re-read route and records it distinctly from archive retrieval", () => {
		const observed = baselineObserved("no-compaction");
		observed.compactions = { staged: 0, applied: 0, receipts: [] };
		observed.memoryToolAvailable = false;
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
