/** Data a handoff seed is built from, shared by the handoff command and its overlay. */

export interface HandoffSources {
 anchor?: { name: string; summary: string };
 ledger?: string;
 /** Set instead of ledger when no state reader is installed, so the seed says why the ledger is missing. */
 ledgerUnavailable?: string;
 pinPaths: string[];
 /** `query` is absent when nothing could be asked; `text` then says so. */
 recall?: { query?: string; text: string };
 lineage: { sessionId: string; branchHeadId?: string; cwd: string; when: string };
 note?: string;
}

export interface Handoff {
 name: string;
 content: string;
 summary: string;
}

export interface PreparedHandoff {
 sources: HandoffSources;
 handoff: Handoff;
 names: string[];
}

/** One-line summary of a prepared seed. */
export function handoffHeader(prepared: PreparedHandoff): string {
 return `Seed: ${prepared.handoff.content.length} chars · sources: ${prepared.names.join(", ")}`;
}
