import type { BlockKind, BlockOrigin } from "../../../shared/src/types.ts";

export type BlockOp =
 | { op: "add"; kind: BlockKind; lit?: string; text?: string; rejected?: string; ev?: string[] }
 | { op: "update"; id: string; lit?: string; text?: string; rejected?: string; ev?: string[] }
 | { op: "close"; id: string; ev: string[] }
 | { op: "reopen"; id: string; ev: string[] }
 | { op: "supersede"; id: string; kind?: BlockKind; lit?: string; text?: string; ev: string[] };

export interface ProgressItem { t: string; s: "observed" | "planned"; ev?: string[]; supported?: boolean }

export interface ReducerOutput {
 goal?: { lit: string } | { text: string };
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
 origin: BlockOrigin;
 from?: string;
 messageId?: string;
}
