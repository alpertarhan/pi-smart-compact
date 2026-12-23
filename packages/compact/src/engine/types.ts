import type { BlockKind, BlockOrigin } from "../../../shared/src/types.ts";

export type UserEvidence = {
 lit?: string;
 intent?: string;
 target?: string;
};

export type BlockOp = UserEvidence & (
 | { op: "add"; kind: BlockKind; text?: string; rejected?: string; ev?: string[] }
 | { op: "update"; id: string; text?: string; rejected?: string; ev?: string[] }
 | { op: "close"; id: string; ev: string[] }
 | { op: "reopen"; id: string; ev: string[] }
 | { op: "supersede"; id: string; kind?: BlockKind; text?: string; ev: string[] }
);

export interface ProgressItem extends UserEvidence { t: string; s: "observed" | "planned"; ev?: string[]; supported?: boolean }

export interface ReducerOutput {
 goal?: { lit: string; intent?: string } | { text: string };
 ops: BlockOp[];
 /** ops of the reply that were not objects and were dropped */
 droppedOps?: number;
 done: ProgressItem[];
 inFlight: ProgressItem[];
 /** the first item is the single next action */
 next: string[];
 blocker?: string;
 /** q<n> of at most four QUOTES entries: the peer and user messages to carry verbatim */
 quotes?: string[];
 /** Display-only groups of equivalent model entries, representative first. */
 duplicates?: string[][];
}

/** A contained literal of the scan's index: { m, s, role } from a map note, resolved by code. */
export interface BlockLiteral {
 text: string;
 entryId: string;
 role: "constraint" | "path" | "command" | "error";
 /** A map span or preview is a locator, never a complete user instruction. */
 partial?: boolean;
 /** Sentence aliases refer back to the complete turn in the same request. */
 parent?: string;
 origin: BlockOrigin;
 from?: string;
 messageId?: string;
}
