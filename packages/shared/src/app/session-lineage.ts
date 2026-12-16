/** Read-only walk up `parentSession` headers (handoff/fork); never opens or writes a session through Pi. */
import * as fs from "node:fs";
import * as path from "node:path";
import { parseSessionEntries, SessionManager, type ExtensionContext, type FileEntry, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { LINEAGE_MAX_DEPTH, LINEAGE_MAX_FILE_BYTES } from "../constants.ts";
import { isRecord } from "../utils/type-guards.ts";
import { ANCHOR_CUSTOM_TYPE } from "./navigation-data.ts";

export interface LineageSession { sessionId: string; file: string; branch: SessionEntry[]; depth: number }

function parentBranch(parent: SessionManager, child: SessionEntry[]): SessionEntry[] | undefined {
  for (const entry of child) {
    if (entry.type !== "custom_message" || entry.customType !== ANCHOR_CUSTOM_TYPE ||
        !isRecord(entry.details) || !("handoff" in entry.details)) continue;
    // A native fork copies the seed with its original id; it describes the next hop.
    const original = parent.getEntry(entry.id);
    if (original?.type === "custom_message" && original.customType === ANCHOR_CUSTOM_TYPE) continue;
    const { handoff } = entry.details;
    if (!isRecord(handoff) || handoff.fromSessionId !== parent.getSessionId()) return;
    const head = handoff.branchHeadId;
    if (typeof head !== "string" || !head || !parent.getEntry(head)) return;
    return parent.getBranch(head);
  }
  return parent.getBranch();
}

/**
 * Parent sessions nearest-first. The walk stops at an invalid handoff, a missing, unreadable,
 * oversized, header-less or already-seen file, and after `maxDepth` levels.
 */
export async function loadLineage(ctx: Pick<ExtensionContext, "sessionManager">, options: {
  maxDepth?: number; maxBytes?: number; signal?: AbortSignal;
} = {}): Promise<LineageSession[]> {
  const maxDepth = options.maxDepth ?? LINEAGE_MAX_DEPTH;
  const maxBytes = options.maxBytes ?? LINEAGE_MAX_FILE_BYTES;
  const own = ctx.sessionManager.getSessionFile();
  const seen = new Set<string>([ctx.sessionManager.getSessionId()]);
  if (own) seen.add(path.resolve(own));
  const lineage: LineageSession[] = [];
  let parent = ctx.sessionManager.getHeader()?.parentSession;
  for (let depth = 1; depth <= maxDepth && parent && path.isAbsolute(parent); depth++) {
    if (options.signal?.aborted) throw new Error("Context operation cancelled.");
    const file = path.resolve(parent);
    if (seen.has(file)) break;
    seen.add(file);
    const childBranch = lineage.at(-1)?.branch ?? ctx.sessionManager.getBranch();
    let entries: FileEntry[];
    try {
      const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || !stat.size || stat.size > maxBytes) break;
        // A live parent can grow during the read. One extra byte rejects a changed snapshot.
        const bytes = Buffer.allocUnsafe(stat.size + 1);
        let offset = 0;
        while (offset < bytes.length) {
          options.signal?.throwIfAborted();
          const { bytesRead } = await handle.read(bytes, offset, Math.min(512 * 1024, bytes.length - offset), offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        options.signal?.throwIfAborted();
        if (offset !== stat.size) break;
        entries = parseSessionEntries(bytes.toString("utf8", 0, offset));
      } finally {
        await handle.close();
      }
    } catch {
      if (options.signal?.aborted) throw new Error("Context operation cancelled.");
      break;
    }
    const header = entries[0];
    if (header?.type !== "session" || typeof header.id !== "string" || !header.id || seen.has(header.id)) break;
    seen.add(header.id);
    const cwd = typeof header.cwd === "string" && header.cwd ? header.cwd : process.cwd();
    // No session file: the in-memory manager cannot write back.
    const session = SessionManager.inMemory(cwd, undefined, entries);
    const branch = parentBranch(session, childBranch);
    if (!branch) break;
    lineage.push({ sessionId: session.getSessionId(), file, branch, depth });
    parent = typeof header.parentSession === "string" ? header.parentSession : undefined;
  }
  return lineage;
}
